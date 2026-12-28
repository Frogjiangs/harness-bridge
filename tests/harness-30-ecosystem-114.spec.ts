import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { generateClientConfig, resolveClientId, type InitDefaults } from '../src/client-config-gen.ts'
import {
  CLIENT_CONNECT_CATALOG, CLIENT_GROUPS, MCP_CLIENTS, buildClientQuickCommand,
} from '../src/client-catalog.ts'
import { formatSubscriptionHelp } from '../src/subscription-cli.ts'

const test: (name: string, body: () => void | Promise<void>) => void =
  process.env.VITEST ? (await import('vitest')).it : (await import('node:test')).test

const groups = {
  terminal: ['claude-code', 'codex', 'gemini-cli', 'qwen-code', 'opencode', 'crush', 'goose', 'droid',
    'amp', 'auggie', 'openhands', 'mistral-vibe', 'pi', 'hermes', 'oh-my-pi', 'kimi-cli', 'forgecode',
    'iflow', 'letta-code', 'copilot-cli', 'rovo-dev', 'amazon-q', 'warp',
    'junie-cli', 'command-code', 'mimo-code', 'grok-build', 'codewhale', 'nanocoder'],
  ide: ['cursor', 'windsurf', 'zed', 'kiro', 'trae', 'void', 'qoder', 'codebuddy'],
  extension: ['cline', 'roo-code', 'kilo-code', 'continue', 'vscode-copilot', 'jetbrains-ai', 'augment', 'mcphub-nvim'],
  orchestrator: ['t3', 'antigravity', 'openclaw', 'claude-desktop', 'cherry-studio', 'nanobot', 'zeroclaw', 'nanoclaw', 'picoclaw', 'generic'],
}
const ids = Object.values(groups).flat()
const aliases = {
  claude: 'claude-code', 'codex-cli': 'codex', gemini: 'gemini-cli', qwen: 'qwen-code',
  'charm-crush': 'crush', 'block-goose': 'goose', 'factory-droid': 'droid', 'sourcegraph-amp': 'amp',
  'augment-cli': 'auggie', vibe: 'mistral-vibe', 'pi-coding-agent': 'pi', 'void-editor': 'void',
  roo: 'roo-code', kilo: 'kilo-code', copilot: 'vscode-copilot', 'copilot-byok': 'vscode-copilot',
  vscode: 'vscode-copilot', jetbrains: 'jetbrains-ai', junie: 'junie-cli', 'augment-code': 'augment', 't3-code': 't3',
  'pi-mono': 'pi', 'hermes-agent': 'hermes', 'nous-hermes': 'hermes', omp: 'oh-my-pi', kimi: 'kimi-cli', 'kimi-code': 'kimi-cli',
  forge: 'forgecode', 'iflow-cli': 'iflow', letta: 'letta-code', 'github-copilot-cli': 'copilot-cli',
  rovodev: 'rovo-dev', 'atlassian-rovo': 'rovo-dev', 'q-cli': 'amazon-q', 'amazon-q-cli': 'amazon-q',
  'warp-ai': 'warp', 'warp-terminal': 'warp', 'kiro-cli': 'kiro', agy: 'antigravity',
  'qoder-cli': 'qoder', 'qoder-ide': 'qoder', 'codebuddy-cli': 'codebuddy',
  'grok-build-desktop': 'cursor', devin: 'windsurf', workbuddy: 'codebuddy',
  neovim: 'mcphub-nvim', nvim: 'mcphub-nvim', avante: 'mcphub-nvim', 'avante-nvim': 'mcphub-nvim',
  codecompanion: 'mcphub-nvim', 'codecompanion-nvim': 'mcphub-nvim',
  cherrystudio: 'cherry-studio', cherry: 'cherry-studio', 'hkuds-nanobot': 'nanobot',
}
const han = /\p{Script=Han}/u
const root = fileURLToPath(new URL('..', import.meta.url))
const base: InitDefaults = {
  runtime: { command: '/opt/bin/node', runAsNode: false }, entryPath: '/opt/dsh-bridge.mjs',
  dshHome: '/data/bridge', customHome: false, windows: false,
}
const snippet = (s: string) => s.split('\n\n')[0]
const init = (...args: string[]) => generateClientConfig(args, base)

test('CLI and panel share 55 distinct IDs with 29/8/8/10 members and the same manual setup', () => {
  assert.equal(new Set(CLIENT_CONNECT_CATALOG.map(c => c.id)).size, 55)
  assert.deepEqual(Object.values(groups).map(g => g.length), [29, 8, 8, 10])
  assert.deepEqual(Object.keys(MCP_CLIENTS), ids)
  assert.deepEqual(CLIENT_GROUPS.map(g => g.id), Object.keys(groups))
  for (const group of CLIENT_GROUPS) {
    assert.deepEqual(CLIENT_CONNECT_CATALOG.filter(c => c.group === group.id).map(c => c.id), groups[group.id])
    assert.doesNotMatch(group.en, han)
  }
  for (const { id, name } of CLIENT_CONNECT_CATALOG) {
    assert.equal(MCP_CLIENTS[id], name)
    assert.doesNotMatch(name, han)
    assert.equal(buildClientQuickCommand(id, { lang: 'en' }), 'node dsh-bridge.mjs init --client ' + id + ' --lang en')
    assert.doesNotMatch(init('--client', id), /--remembered|--profile|paired-device|grantId|autoApprove|allowedTools|secret|password|api[_-]?key/i)
  }
})

const css = readFileSync(join(root, 'src/client/bridge.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')

test('the 360px panel lets long client names shrink and reserves full width for field selects', () => {
  const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)]
  const styles = (selector: string) => rules.filter(([, list]) => list.trim().split(/\s*,\s*/).includes(selector))
    .map(([, , body]) => body).join('\n')
  for (const selector of ['.hb-details', '.hb-details-body', '.hb-field', '.hb-select']) {
    assert.match(styles(selector), /min-inline-size:\s*0;/, selector)
  }
  for (const selector of ['.hb-details-body', '.hb-field']) {
    assert.match(styles(selector), /grid-template-columns:\s*minmax\(0,\s*1fr\);/, selector)
  }
  assert.match(styles('.hb-select'), /max-inline-size:\s*100%;/)
  assert.doesNotMatch(styles('.hb-select'), /(?:^|[;\s])inline-size:\s*100%;/)
  assert.match(styles('.hb-field > .hb-select'), /(?:^|[;\s])inline-size:\s*100%;/)
})

test('coarse pointers get a taller select after the default sizing rule', () => {
  const afterBase = css.slice(css.search(/\.hb-select\s*\{[^}]*min-block-size:\s*28px/))
  const coarse = afterBase.split(/@media\s*\(pointer:\s*coarse\)\s*\{/).slice(1).map(block => block.split(/\n}/)[0])
  assert.match(coarse.join('\n'), /\.hb-select\s*\{[^}]*min-block-size:\s*2rem;/)
})

test('command previews reject lone surrogates and preserve valid supplementary characters', () => {
  for (const connectorCliPath of ['C:\\test\ud800\\dsh-bridge.mjs', '/tmp/\udc00/dsh-bridge.mjs']) {
    assert.equal(buildClientQuickCommand('t3', { connectorCliPath }), '')
  }
  assert.ok(buildClientQuickCommand('t3', { connectorCliPath: '/tmp/🚀/dsh-bridge.mjs' }).includes('🚀'))
})

test('aliases and mixed case reuse the canonical pairing, including the profile-free T3 record', () => {
  const names = CLIENT_CONNECT_CATALOG.flatMap(c => [c.id, ...c.aliases])
  assert.equal(new Set(names).size, names.length)
  assert.equal(new Set(names).size, ids.length + Object.keys(aliases).length)
  assert.equal(init('--client', '赫尔墨斯', '--remembered'), init('--client', 'hermes', '--remembered'))
  for (const [input, id] of [...ids.map(id => [id, id]), ...Object.entries(aliases)]) {
    const mixed = ' ' + input.toUpperCase() + ' '
    assert.equal(resolveClientId(mixed), id)
    const usual = init('--client', id, '--remembered')
    // junie used to mean jetbrains-ai, so that name also says how to move an old entry.
    if (input === 'junie') assert.ok(init('--client', mixed, '--remembered').startsWith(usual + '\n'))
    else assert.equal(init('--client', mixed, '--remembered'), usual)
  }
  assert.doesNotMatch(init('--client', 'T3-Code', '--remembered'), /--profile/)
  for (const id of ['constructor', 'toString', '__proto__', 'vscode --remembered', 'unknown']) {
    assert.equal(resolveClientId(id), undefined)
    assert.throws(() => init('--client', id), /--client/)
  }
})

for (const id of ids) test('init ' + id + ' preserves stdio arguments in both languages on Windows and POSIX', () => {
  for (const platform of ['win32', 'posix']) {
    const win = platform === 'win32'
    const dir = win ? "D:\\O'Brien #1\\" : "/data/O'Brien #1: \"quoted\"\\dir/"
    const command = dir + (win ? 'node.exe' : 'node')
    const entry = dir + 'dsh-bridge.mjs'
    const workspace = dir + 'work space'
    const defaults = {
      runtime: { command, runAsNode: false }, entryPath: entry,
      windows: !win, customHome: true, dshHome: dir + 'DSH',
    }
    const flags = ['--remembered', '--profile', 'work_1', '--workspace', workspace]
    const args = [entry, ...flags]
    const env = { DSH_HOME: defaults.dshHome }
    const server = { command, args, env }
    const named = { 'dsh-bridge': server }
    const typed = { 'dsh-bridge': { type: 'stdio', ...server } }
    const make = (lang: string) => generateClientConfig(['--client', id, '--platform', platform, '--lang', lang, ...flags], defaults)
    const en = make('en'), zh = make('zh')
    assert.doesNotMatch(en, han)
    assert.match(en, /To remove/)
    assert.match(zh, /移除/)
    const block = snippet(en)
    assert.equal(snippet(zh), block)
    const dashes = win ? "'--'" : '--'
    if (id === 'command-code') {
      const q = (s: string) => "'" + s.replaceAll("'", win ? "''" : "'\\''") + "'"
      assert.equal(block, (win ? 'cmdc' : 'cmd') + ' mcp add --env ' + q('DSH_HOME=' + defaults.dshHome) +
        ' dsh-bridge ' + dashes + ' ' + q(command) + ' ' + q(entry) + " --remembered --profile 'work_1' --workspace " + q(workspace))
    } else if (id === 'claude-code') {
      const q = (s: string) => "'" + s.replaceAll("'", win ? "''" : "'\\''") + "'"
      assert.equal(block, 'claude mcp add --env ' + q('DSH_HOME=' + defaults.dshHome) +
        ' --transport stdio --scope local dsh-bridge ' + dashes + ' ' + q(command) + ' ' + q(entry) +
        " --remembered --profile 'work_1' --workspace " + q(workspace))
      assert.ok(en.includes('~/.claude.json') && en.includes('settings.json') && en.includes('.mcp.json'))
    } else if (id === 'hermes') {
      assert.deepEqual(block.split('\n'), [
        'mcp_servers:', '  dsh-bridge:', '    command: ' + JSON.stringify(command),
        '    args:', ...args.map(a => '      - ' + JSON.stringify(a)), '    timeout: 620',
        '    env:', '      DSH_HOME: ' + JSON.stringify(defaults.dshHome),
      ])
      assert.ok(en.includes(win ? '%LOCALAPPDATA%\\hermes\\config.yaml' : '~/.hermes/config.yaml'))
      assert.ok(en.includes('hermes mcp add dsh-bridge -- <cmd>'))
      assert.ok(en.includes('mcp_servers.dsh-bridge'))
    } else if (id === 'zeroclaw') {
      assert.deepEqual(block.split('\n'), [
        '[mcp]', 'enabled = true', '[[mcp.servers]]', 'name = "dsh-bridge"', 'transport = "stdio"',
        'command = ' + JSON.stringify(command), 'args = ' + JSON.stringify(args),
        'env = { DSH_HOME = ' + JSON.stringify(defaults.dshHome) + ' }', 'tool_timeout_secs = 600',
      ])
      assert.ok(en.includes('~/.zeroclaw/config.toml') && en.includes('mcp_bundles'))
    } else if (id === 'grok-build') {
      assert.deepEqual(block.split('\n'), [
        '[mcp_servers.dsh-bridge]', 'command = ' + JSON.stringify(command), 'args = ' + JSON.stringify(args),
        '[mcp_servers.dsh-bridge.env]', 'DSH_HOME = ' + JSON.stringify(defaults.dshHome),
      ])
    } else if (id === 'codex' || id === 'mistral-vibe') {
      const codex = id === 'codex'
      assert.deepEqual(block.split('\n'), [
        ...(codex ? ['[mcp_servers.dsh-bridge]'] : ['[[mcp_servers]]', 'name = "dsh-bridge"', 'transport = "stdio"']),
        'command = ' + JSON.stringify(command), 'args = ' + JSON.stringify(args),
        ...(codex ? ['startup_timeout_sec = 15', 'tool_timeout_sec = 620', '[mcp_servers.dsh-bridge.env]',
          'DSH_HOME = ' + JSON.stringify(defaults.dshHome)] : ['env = { DSH_HOME = ' + JSON.stringify(defaults.dshHome) + ' }', 'tool_timeout_sec = 620']),
      ])
    } else if (id === 'goose') {
      assert.deepEqual(block.split('\n'), [
        'extensions:', '  dsh-bridge:', '    name: DSH Bridge', '    type: stdio', '    cmd: ' + JSON.stringify(command),
        '    args:', ...args.map(a => '      - ' + JSON.stringify(a)), '    enabled: true', '    timeout: 620', '    envs:',
        '      DSH_HOME: ' + JSON.stringify(defaults.dshHome),
      ])
      assert.ok(en.includes(win ? '%APPDATA%\\Block\\goose\\config\\config.yaml' : '~/.config/goose/config.yaml'))
    } else {
      const local = { type: 'local', command: [command, ...args], environment: env }
      const formats: Record<string, object> = {
        'junie-cli': { mcpServers: { 'dsh-bridge': { ...server, timeout: 620_000 } } },
        'jetbrains-ai': { mcpServers: { 'dsh-bridge': { ...server, timeout: 620_000 } } },
        'mimo-code': { mcp: { 'dsh-bridge': { ...local, timeout: 620_000 } } },
        nanocoder: { mcpServers: { 'dsh-bridge': { transport: 'stdio', ...server, toolTimeout: 620_000 } } },
        opencode: { mcp: { 'dsh-bridge': { ...local, enabled: true, timeout: 620_000 } } },
        crush: { mcp: typed }, droid: { 'dsh-bridge': { type: 'stdio', ...server, timeout: 620_000 } },
        'gemini-cli': { mcpServers: { 'dsh-bridge': { ...server, timeout: 620_000 } } },
        'qwen-code': { mcpServers: { 'dsh-bridge': { ...server, timeout: 620_000 } } },
        'kimi-cli': { mcpServers: { 'dsh-bridge': { ...server, toolTimeoutMs: 620_000 } } },
        amp: { 'amp.mcpServers': named },
        pi: { mcpServers: { 'dsh-bridge': { ...server, lifecycle: 'keep-alive' } } },
        'oh-my-pi': { mcpServers: typed }, 'cherry-studio': { mcpServers: { 'dsh-bridge': { type: 'stdio', ...server, timeout: 620 } } },
        'copilot-cli': { mcpServers: { 'dsh-bridge': { type: 'stdio', ...server, tools: ['*'], timeout: 620_000 } } },
        'rovo-dev': { mcpServers: { 'dsh-bridge': { transport: 'stdio', ...server } } },
        nanobot: { tools: { mcpServers: { 'dsh-bridge': { ...server, toolTimeout: 620 } } } },
        picoclaw: { tools: { mcp: { enabled: true, servers: { 'dsh-bridge': { enabled: true, ...server } } } } },
        zed: { context_servers: { 'dsh-bridge': { ...server, timeout: 600 } } },
        cline: { mcpServers: { 'dsh-bridge': { ...server, timeout: 620 } } },
        trae: { mcpServers: { 'dsh-bridge': { ...server, env: { ...env, RUN_MCP_TIMEOUT_MS: '620000' } } } },
        'kilo-code': { mcp: { 'dsh-bridge': { ...local, enabled: true } } },
        'vscode-copilot': { mcpServers: { 'dsh-bridge': { type: 'stdio', ...server, tools: ['*'], timeout: 620_000 } } },
        openclaw: { mcp: { servers: { 'dsh-bridge': { ...server, requestTimeoutMs: 620_000 } } } },
        antigravity: { mcpServers: { 'dsh-bridge': { ...server, timeoutSeconds: 620 } } },
        generic: server,
      }
      assert.deepEqual(JSON.parse(block), formats[id] ?? { mcpServers: named })
      if (id === 'nanoclaw' || id === 'letta-code') {
        const alternative = id === 'nanoclaw'
          ? { $schema: 'https://agent-plugins.org/schemas/1.0.0/mcp.schema.json', mcpServers: typed }
          : { server_name: 'dsh-bridge', config: { mcp_server_type: 'stdio', ...server } }
        for (const text of [en, zh]) assert.deepEqual(JSON.parse(text.split('\n\n')[2]), alternative)
      }
      if (id === 'claude-desktop') {
        const files = win ? ['%APPDATA%\\Claude\\claude_desktop_config.json']
          : ['~/.config/Claude/claude_desktop_config.json', '~/Library/Application Support/Claude/claude_desktop_config.json']
        for (const text of [en, zh]) for (const file of files) assert.ok(text.includes(file))
      }
      if (id === 'zed' || id === 'generic' || id === 'opencode') {
        const alternative = id === 'zed'
          ? { context_servers: { 'dsh-bridge': { command: { path: command, args, env } } } }
          : id === 'generic' ? { mcpServers: named } : { mcp: { servers: { 'dsh-bridge': { ...local, timeout: { execution: 620_000 } } } } }
        for (const text of [en, zh]) assert.deepEqual(JSON.parse(text.split('\n\n')[2]), alternative)
      }
      if (id === 'droid') assert.match(en, /inside the mcpServers object/)
      if (id === 'antigravity') assert.match(en, /~\/\.gemini\/config\/mcp_config\.json \(stdio\)/)
      if (id === 'continue') {
        assert.match(en, /IDE.*\.continue\/mcpServers\/dsh-bridge\.json/)
        assert.match(en, /cn.*~\/\.continue\/config\.yaml/)
        assert.match(en, /mcpServers:\n  - name: dsh-bridge\n    type: stdio/)
      }
    }
  }
})

test('community setup points to each client’s own file and removal key in both languages', () => {
  const hints = {
    pi: ['pi install npm:pi-mcp-adapter', '/mcp-adapter setup', '~/.config/mcp/mcp.json', '.mcp.json', '~/.pi/agent/mcp.json', '.pi/mcp.json', 'lazy', '10'],
    'oh-my-pi': ['~/.omp/agent/mcp.json', '.omp/mcp.json'],
    'kimi-cli': ['~/.kimi-code/mcp.json', '$KIMI_CODE_HOME/mcp.json', '.kimi-code/mcp.json', '/mcp-config'],
    forgecode: ['.mcp.json', 'forge mcp import'],
    iflow: ['~/.iflow/settings.json', 'iflow mcp add alternate'],
    'letta-code': ['Letta Agent SDK', '/v1/mcp-servers/'],
    'copilot-cli': ['~/.copilot/mcp-config.json', '$COPILOT_HOME/mcp-config.json', '.github/mcp.json'],
    'rovo-dev': ['~/.rovodev/mcp.json', 'acli rovodev mcp'],
    'amazon-q': ['~/.aws/amazonq/mcp.json', '.amazonq/mcp.json', 'useLegacyMcpJson'],
    warp: ['~/.warp/.mcp.json', ' .warp/.mcp.json', 'Settings → Agents → MCP servers'],
    qoder: ['~/.qoder/settings.json', '.qoder/settings.json', 'qoder mcp add'],
    codebuddy: ['~/.codebuddy/.mcp.json', '~/.codebuddy/mcp.json'],
    'mcphub-nvim': ['~/.config/mcphub/servers.json'],
    'cherry-studio': ['MCP', 'JSON'],
    nanobot: ['~/.nanobot/config.json'],
    nanoclaw: ['.mcp.json', 'mcp.json'],
    picoclaw: ['~/.picoclaw/config.json', 'picoclaw mcp add'],
  }
  for (const [id, tokens] of Object.entries(hints)) {
    const key = id === 'nanobot' ? 'tools.mcpServers' : id === 'picoclaw' ? 'tools.mcp.servers' : 'mcpServers'
    for (const lang of ['zh', 'en']) {
      const text = init('--client', id, '--lang', lang, '--name', 'alternate')
      const [json, guide] = text.split('\n\n')
      const entries = key.split('.').reduce((o, k) => o[k], JSON.parse(json))
      assert.deepEqual(Object.keys(entries), ['alternate'])
      assert.ok(guide.includes(key + '.alternate'))
      for (const token of tokens) assert.ok(guide.includes(token), id + ' missing ' + token)
      if (id === 'cherry-studio') assert.ok(guide.includes(lang === 'en' ? 'Settings → MCP Servers → Import from JSON' : '设置 → MCP 服务器 → 从 JSON 导入'))
    }
  }
})

test('Hermes and ZeroClaw quote scalar-like names, omit empty env and preserve Electron launch flags', () => {
  const electron = { ...base, runtime: { command: '/apps/Host', runAsNode: true } }
  for (const id of ['hermes', 'zeroclaw']) {
    // Hermes refuses true, false and null, which Smart Flash cannot read back as keys.
    const args = ['--client', id, '--name', id === 'hermes' ? 'yes' : 'true']
    const block = snippet(init(...args))
    assert.doesNotMatch(block, /env[: ]|DSH_HOME/)
    const actual = snippet(generateClientConfig(args, electron))
    if (id === 'hermes') {
      assert.match(actual, /^mcp_servers:\n  "yes":\n    command: "\/apps\/Host"/)
      assert.ok(actual.endsWith('    env:\n      ELECTRON_RUN_AS_NODE: "1"'))
    } else {
      assert.ok(actual.includes('name = "true"'))
      assert.ok(actual.endsWith('env = { ELECTRON_RUN_AS_NODE = "1" }\ntool_timeout_secs = 600'))
    }
    for (const path of ['/x\n[mcp]', '/x\rkey: true', '/x\u0085next', '/x\u2028next', '/x\u2029next', '/x\ufffe', '/x\uffff']) {
      assert.throws(() => init(...args, '--entry', path), /--entry/)
    }
  }
})

test('path and option rejection precedes serialization, with safe project JSON for Claude', () => {
  for (const id of ids) {
    const args = ['--client', id]
    for (const flags of [
      ['--platform', 'unix'], ['--platform', 'win32', '--platform', 'posix'], ['--entry', '/path\nbad'],
      ['--node', 'node'], ['--platform', 'win32', '--node', 'D:\\bad|file'], ['--profile', 'test'],
      ['--workspace', '/path'], ['--remembered', '--profile', '../t3'], ['--name', 'bad:\nline'],
    ]) assert.throws(() => init(...args, ...flags))
  }
  for (const path of ['C:\\R&D', 'C:\\value%1', 'C:\\a^b', 'C:\\not!safe', 'C:\\(test)', 'C:\\with space\\']) {
    const flags = ['--client', 'Claude', '--entry', path, '--platform=win32']
    assert.throws(() => init(...flags), /--project.*\.mcp\.json/)
    assert.equal(JSON.parse(snippet(init(...flags, '--project'))).mcpServers['dsh-bridge'].args[0], path)
  }
  assert.throws(() => init('--list', '--client', 'codex'), /--list/)
  assert.throws(() => init('--list', '--list'), /--list/)
  assert.doesNotMatch(init('--client', 'goose'), /envs:|DSH_HOME/)
  const electron = { ...base, runtime: { command: '/apps/Host', runAsNode: true } }
  const yaml = generateClientConfig(['--client', 'goose', '--name', 'true'], electron)
  assert.match(yaml, /\n  "true":\n    name: "true"/)
  assert.match(yaml, /envs:\n      ELECTRON_RUN_AS_NODE: "1"/)
  assert.doesNotMatch(yaml, /DSH_HOME/)
  const toml = generateClientConfig(['--client', 'vibe', '--name', 'custom'], electron)
  assert.match(toml, /name = "custom"/)
  assert.match(toml, /env = \{ DSH_HOME = "\/data\/bridge", ELECTRON_RUN_AS_NODE = "1" \}/)
})

test('SQLite is resolved at construction and reports a missing built-in explicitly', () => {
  const result = spawnSync(process.execPath, ['--no-experimental-sqlite', '--input-type=module', '-e', `
    import assert from 'node:assert/strict'
    const lookup = process.getBuiltinModule
    let calls = 0
    process.getBuiltinModule = id => {
      if (id === 'node:sqlite') calls++
      return lookup(id)
    }
    const { DatabaseSync } = await import('./scripts/owner-sqlite.mjs')
    assert.equal(calls, 0)
    assert.throws(() => new DatabaseSync(':memory:'), {
      code: 'ERR_UNKNOWN_BUILTIN_MODULE', message: /node:sqlite requires Node 24/
    })
    assert.equal(calls, 1)
  `], { cwd: root, windowsHide: true, timeout: 4_000, encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr)
})

test('packaged peer help works without SQLite and peer and owner commands persist local data on Node 24', async () => {
  const { buildConnector } = await import(/* @vite-ignore */ new URL('../scripts/build-connector.mjs', import.meta.url).href)
  const out = mkdtempSync(join(tmpdir(), 'hb-sqlite-114-'))
  try {
    await buildConnector({ version: '0.5.4', release: true, out })
    const home = join(out, 'dsh')
    const workspace = join(out, 'work')
    mkdirSync(workspace)
    const run = (...args: string[]) => {
      const result = spawnSync(process.execPath, args, {
        cwd: out, windowsHide: true, timeout: 4_000, encoding: 'utf8',
        env: { HOME: out, USERPROFILE: out, DSH_HOME: home, HB_LANG: 'en' },
      })
      assert.equal(result.status, 0, result.stderr || result.stdout)
      assert.equal(result.stderr, '')
      return result.stdout.trimEnd()
    }
    const noSqlite = '--no-experimental-sqlite'
    const help = run(noSqlite, 'dsh-bridge.mjs', 'peer', 'help')
    assert.match(help, /node dsh-bridge\.mjs peer <command>/)
    assert.deepEqual(JSON.parse(run(noSqlite, 'dsh-bridge.mjs', 'peer', 'help', '--json')), { code: 'HELP', message: help })
    assert.equal(run(noSqlite, '--input-type=module', '-e',
      "import { runPeerCli } from './peer-bridge.mjs'; process.exitCode = await runPeerCli(['help'])"), help)

    const peer = (...args: string[]) => JSON.parse(run('dsh-bridge.mjs', 'peer', ...args,
      '--dir', join(out, 'peers'), '--private-dir-verified', '--json'))
    assert.equal(peer('pair', '--peer', 'B', '--direction', 'out', '--billing', 'local', '--workspace', workspace).code, 'PAIRED')
    assert.equal(peer('status').grants, 1)

    const { JobStore } = await import('../src/store.ts')
    const dir = join(home, 'state', 'harness-bridge')
    mkdirSync(dir, { recursive: true })
    const db = new JobStore(join(dir, 'live-desktop-jobs.sqlite'))
    try {
      const at = Date.now() - 90 * 86_400_000
      const scope = 'live:main'
      const { job } = db.create(scope, 'example', 'fingerprint', at)
      db.transition(scope, job.id, ['queued'], 'running', {}, at + 1)
      db.append(scope, job.id, 'log', { i: 1 }, false, at + 2)
      db.append(scope, job.id, 'log', { i: 2 }, false, at + 3)
      db.transition(scope, job.id, ['running'], 'completed', { result: 'done' }, at + 4)
    } finally { db.close() }
    const owner = (...args: string[]) => JSON.parse(run('owner-device.mjs', ...args, '--json'))
    assert.equal(owner('ledger-stats').eventRows, 2)
    assert.equal(owner('ledger-compact', '--older-than-days', '30').deletedEvents, 1)
    assert.equal(owner('ledger-stats').eventRows, 1)
  } finally {
    rmSync(out, { recursive: true, force: true, maxRetries: 3 })
  }
})

test('packaged init lists four localized groups and guides non-stdio users without write access', async () => {
  const { buildConnector } = await import(/* @vite-ignore */ new URL('../scripts/build-connector.mjs', import.meta.url).href)
  const releaseUrl = new URL('../scripts/release-live.mjs', import.meta.url)
  const scanShipped = existsSync(releaseUrl)
    ? (await import(/* @vite-ignore */ releaseUrl.href)).scanShipped
    : (_name: string, code: string) => (/\/\.(?:claude|codex|t3)[\w-]*\//i.test(code) ? ['PRIVATE_DIR'] : [])
  const out = mkdtempSync(join(tmpdir(), 'hb-init-114-'))
  try {
    const built = await buildConnector({ version: '0.5.4', release: true, out })
    assert.deepEqual(built.findings.errors, [])
    assert.deepEqual(built.findings.warnings, [])
    assert.deepEqual(built.missing, [])
    assert.equal(built.entries.length, 4)
    for (const { file, inputs } of built.entries) {
      const code = readFileSync(join(out, file), 'utf8')
      assert.deepEqual(scanShipped('connector/' + file, code), [])
      assert.doesNotMatch(code, /(?:\bfrom\s*|\bimport\s*|\brequire\s*\(\s*)['"]node:sqlite['"]/)
      if (file === 'dsh-bridge.mjs') {
        assert.doesNotMatch(inputs.join('\n'), /@deepseek-ai\//)
        assert.doesNotMatch(code, /@deepseek-ai\//)
      }
    }
    const run = (...args: string[]) => spawnSync(process.execPath,
      ['--permission', '--allow-fs-read=*', join(out, 'dsh-bridge.mjs'), 'init', ...args], {
        cwd: out, windowsHide: true, timeout: 4_000, encoding: 'utf8',
        env: { HOME: out, USERPROFILE: out, DSH_HOME: out, API_KEY: 'fixture-hidden-114', HB_LANG: 'zh' },
      })
    for (const lang of ['zh', 'en'] as const) {
      assert.ok(formatSubscriptionHelp(lang).includes('init --list'))
      assert.ok(init('--help', '--lang', lang).includes('init --list'))
      const list = run('--lang', lang, '--list', '--platform=posix')
      assert.equal(list.status, 0, list.stderr)
      assert.equal(list.stderr, '')
      assert.equal(list.stdout, init('--list', '--platform', 'posix', '--lang', lang) + '\n')
      assert.doesNotMatch(list.stdout, /fixture-hidden-114/)
      if (lang === 'en') assert.doesNotMatch(list.stdout, han)
      else assert.match(list.stdout, han)
      const sections = list.stdout.trimEnd().split('\n\n').slice(1)
      assert.match(list.stdout, lang === 'en' ? /^MCP clients \(55\)/ : /^MCP 客户端（55）/)
      assert.equal(sections.length, 4)
      for (const [i, group] of CLIENT_GROUPS.entries()) {
        const [heading, ...lines] = sections[i].split('\n')
        assert.equal(heading, group[lang])
        assert.deepEqual(lines.map(line => line.trim().split(' ')[0]), groups[group.id])
        for (const line of lines) {
          const [input, name, format, path] = line.trim().split(' | ')
          const client = CLIENT_CONNECT_CATALOG.find(c => c.id === input.split(' ')[0])!
          if (client.id === 'iflow' || client.id === 'roo-code') {
            assert.ok(name.startsWith(client.name))
            assert.match(name, lang === 'zh' ? /已停运/ : /discontinued/)
          } else if (client.id === 'amazon-q' || client.id === 'continue') {
            const date = client.id === 'continue' ? '2026-06-19' : '2025-12-08'
            assert.equal(name, client.name + (lang === 'zh' ? `（${date} 起停止维护）` : ` (no longer maintained since ${date})`))
          } else if (['cursor', 'windsurf', 'codebuddy'].includes(client.id)) {
            assert.ok(name.startsWith(client.name + (lang === 'zh' ? '（现名 ' : ' (now ')))
          } else assert.equal(name, client.name)
          assert.equal(format, client.format)
          assert.ok(path)
        }
      }
      for (const id of ['AIDER', 'Plandex', 'GpTeL', 'Emacs-Gptel']) {
        const res = run('--client', id, '--lang', lang)
        assert.equal(res.status, 2)
        assert.equal(res.stdout, '')
        assert.match(res.stderr, /MCP stdio.*Smart Flash.*dsh-bridge init --list.*55/)
        if (/gptel/i.test(id)) {
          assert.match(res.stderr, /mcp\.el.*dsh-bridge init --client generic.*JSON/)
          assert.equal(resolveClientId(id), undefined)
        }
        if (lang === 'en') assert.doesNotMatch(res.stderr, han)
        else assert.match(res.stderr, /本地回环网关/)
      }
    }
    const example = run('--client', 'copilot-byok', '--remembered', '--lang', 'en')
    assert.equal(example.status, 0, example.stderr)
    assert.doesNotMatch(example.stdout, /fixture-hidden-114/)
    assert.deepEqual(JSON.parse(snippet(example.stdout)).mcpServers['dsh-bridge'].args.slice(1),
      ['--remembered', '--profile', 'vscode-copilot'])
  } finally {
    rmSync(out, { recursive: true, force: true, maxRetries: 3 })
  }
})
