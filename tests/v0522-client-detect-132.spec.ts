import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { CLIENT_CONNECT_CATALOG, type McpClient } from '../src/client-catalog.ts'
import { FILE_CLIENTS, planClientInit } from '../src/client-config-gen.ts'
import { parseContinueYaml } from '../src/continue-yaml.ts'
import type { clientReport } from '../src/doctor-clients.ts'

const test: (name: string, body: () => void) => void =
  process.env.VITEST ? (await import('vitest')).it : (await import('node:test')).test

const subCli = fileURLToPath(new URL('../src/subscription-cli.ts', import.meta.url))
const doctorCli = fileURLToPath(new URL('../scripts/doctor.mjs', import.meta.url))
const nodeFlags = ['--experimental-transform-types', '--disable-warning=ExperimentalWarning']
const han = /\p{Script=Han}/u
const secret = 'SYNTHETIC_SECRET_132_DO_NOT_LEAK'

type DetectJson = {
  version: number
  detectedCount: number
  configuredCount: number
  attentionCount: number
  clients: {
    id: McpClient
    name: string
    group: string
    status: 'configured' | 'detected' | 'attention'
    matchedPaths: string[]
    visibleAt: string[]
    unknownAt: string[]
    writable: boolean
    command: string
    advice: string[]
  }[]
}

type DoctorClientsJson = ReturnType<typeof clientReport> & { detectedOnly?: boolean }

function fixture(name: string, body: (box: ReturnType<typeof makeBox>) => void) {
  test(name, () => {
    const root = mkdtempSync(join(realpathSync(tmpdir()), 'hb132-'))
    try { body(makeBox(root)) } finally { rmSync(root, { recursive: true, force: true, maxRetries: 4 }) }
  })
}

function makeBox(root: string) {
  const home = join(root, 'home')
  const cwd = join(root, 'project')
  const appData = join(root, 'appdata')
  const localAppData = join(root, 'localappdata')
  mkdirSync(home, { recursive: true })
  mkdirSync(cwd, { recursive: true })
  mkdirSync(appData, { recursive: true })
  mkdirSync(localAppData, { recursive: true })

  const env: NodeJS.ProcessEnv = {
    SystemRoot: process.env.SystemRoot,
    HOME: home,
    USERPROFILE: home,
    APPDATA: appData,
    LOCALAPPDATA: localAppData,
    DSH_HOME: join(root, 'dsh'),
    TEMP: root,
    TMP: root,
    TMPDIR: root,
  }

  function put(rel: string, data: string) {
    const full = rel.startsWith('~/') ? join(home, rel.slice(2))
      : rel.startsWith('%APPDATA%/') ? join(appData, rel.slice('%APPDATA%/'.length))
      : rel.startsWith('%LOCALAPPDATA%/') ? join(localAppData, rel.slice('%LOCALAPPDATA%/'.length))
      : join(cwd, rel)
    mkdirSync(dirname(full), { recursive: true })
    writeFileSync(full, data, 'utf8')
    return full
  }

  function mk(rel: string) {
    const full = rel.startsWith('~/') ? join(home, rel.slice(2))
      : rel.startsWith('%APPDATA%/') ? join(appData, rel.slice('%APPDATA%/'.length))
      : rel.startsWith('%LOCALAPPDATA%/') ? join(localAppData, rel.slice('%LOCALAPPDATA%/'.length))
      : join(cwd, rel)
    mkdirSync(full, { recursive: true })
    return full
  }

  function runInit(args: string[], expectedStatus = 0) {
    // Run under Node permission model with read-only FS to prove zero writes and zero network.
    const child = spawnSync(process.execPath, [
      ...nodeFlags, '--permission', '--allow-fs-read=*', subCli, 'init', ...args,
    ], { cwd, env, encoding: 'utf8', windowsHide: true, timeout: 15_000 })
    assert.ifError(child.error)
    assert.equal(child.status, expectedStatus, child.stderr || child.stdout)
    const combined = child.stdout + child.stderr
    assert.ok(!combined.includes(secret), 'must never leak config secret')
    assert.ok(!combined.includes(root) && !combined.includes(JSON.stringify(root).slice(1, -1)), 'must never leak host root path')
    return child
  }

  function runDoctor(args: string[], expectedStatus = 0) {
    const child = spawnSync(process.execPath, [
      '--permission', '--allow-fs-read=*', doctorCli, ...args,
    ], { cwd, env, encoding: 'utf8', windowsHide: true, timeout: 15_000 })
    assert.ifError(child.error)
    assert.equal(child.status, expectedStatus, child.stderr || child.stdout)
    const combined = child.stdout + child.stderr
    assert.ok(!combined.includes(secret), 'must never leak config secret')
    assert.ok(!combined.includes(root) && !combined.includes(JSON.stringify(root).slice(1, -1)), 'must never leak host root path')
    return child
  }

  return { root, home, cwd, appData, localAppData, env, put, mk, runInit, runDoctor }
}

fixture('empty machine and generic shared directories/files produce zero false positives', ({ mk, put, runInit, runDoctor }) => {
  const checkZero = () => {
    for (const lang of ['zh', 'en'] as const) {
      const jsonOut = runInit(['--detect', '--json', '--lang', lang])
      assert.equal(jsonOut.stderr, '')
      assert.equal(han.test(jsonOut.stdout), false)
      const data: DetectJson = JSON.parse(jsonOut.stdout)
      assert.equal(data.version, 1)
      assert.equal(data.detectedCount, 0)
      assert.equal(data.configuredCount, 0)
      assert.equal(data.attentionCount, 0)
      assert.deepEqual(data.clients, [])

      const textOut = runInit(['--detect', '--lang', lang])
      assert.equal(textOut.stderr, '')
      assert.equal(han.test(textOut.stdout), lang === 'zh')
      assert.ok(textOut.stdout.includes('init --list'))

      const docJson = runDoctor(['--clients', '--detected', '--json', '--lang', lang])
      assert.equal(docJson.stderr, '')
      const docData: DoctorClientsJson = JSON.parse(docJson.stdout)
      assert.equal(docData.mode, 'clients')
      assert.equal(docData.detectedOnly, true)
      assert.deepEqual(docData.clients, [])
      assert.equal(han.test(docJson.stdout), lang === 'zh')

      const docText = runDoctor(['--clients', '--detected', '--lang', lang])
      assert.equal(docText.stderr, '')
      assert.equal(han.test(docText.stdout), lang === 'zh')
      assert.ok(docText.stdout.includes('init --list'))
    }
  }

  // 1) Completely empty machine
  checkZero()

  // 2) Populate every common generic directory and shared project files (no dsh-bridge)
  for (const dir of [
    '~/.config', '~/.local/share', '~/Library/Preferences', '~/Library/Application Support',
    '~/.aws', '%APPDATA%/Block', '.github', '.vscode',
  ]) mk(dir)
  put('.mcp.json', JSON.stringify({ mcpServers: { unrelated: { command: secret } } }))
  put('mcp.json', JSON.stringify({ mcpServers: { unrelated: { command: secret } } }))
  checkZero()

  // 3) Baseline doctor --clients without --detected remains 100% unchanged (all 55, no detectedOnly key)
  const baseline: DoctorClientsJson = JSON.parse(runDoctor(['--clients', '--json', '--lang', 'en']).stdout)
  assert.equal(baseline.clients.length, CLIENT_CONNECT_CATALOG.length)
  assert.equal(Object.hasOwn(baseline, 'detectedOnly'), false)
})

fixture('detects exclusive client dirs/files, configured entries, and attention issues accurately', ({ mk, put, runInit, runDoctor }) => {
  // Configured clients (valid dsh-bridge entries, no blocking errors)
  put('~/.codex/config.toml', `[mcp_servers.dsh-bridge]\ncommand = "/bin/node"\nargs = ["/opt/dsh-bridge.mjs"]\n[mcp_servers.dsh-bridge.env]\nDSH_HOME = "/data"\nSECRET = "${secret}"\n`)
  put('~/.junie/mcp/mcp.json', JSON.stringify({
    mcpServers: { 'dsh-bridge': { command: '/bin/node', args: ['/opt/dsh-bridge.mjs'], timeout: 620_000 } },
  }))

  // Detected clients (exclusive dirs/files, no dsh-bridge yet)
  mk('~/.cursor')
  mk('~/.nanobot')
  mk('~/.forge')
  mk('~/.cline')
  mk('~/.codewhale')
  mk('~/.config/opencode')
  mk('~/.config/crush')
  mk('~/.config/kilo')
  put('~/.claude.json', JSON.stringify({ projects: {} }))
  put('.roo/mcp.json', JSON.stringify({ mcpServers: {} }))
  put('.trae/mcp.json', JSON.stringify({ mcpServers: {} }))
  put('.vscode/mcp.json', JSON.stringify({ servers: {} }))
  put('~/.gemini/config/mcp_config.json', JSON.stringify({ mcpServers: {} }))

  // Attention clients (conflicts, bad format, corruption, wrong location)
  put('~/.config/mimocode/mimocode.json', JSON.stringify({ mcp: {} }))
  put('~/.config/mimocode/mimocode.jsonc', JSON.stringify({ mcp: {} }))
  put('~/.continue/config.yaml', `name: Test\nversion: 1.0.0\nschema: v1\nmcpServers:\n  dsh-bridge:\n    command: ${secret}\n`)
  put('~/.qwen/settings.json', `{broken ${secret}`)

  const res: DetectJson = JSON.parse(runInit(['--detect', '--json', '--lang', 'en']).stdout)
  assert.equal(res.version, 1)
  assert.equal(res.clients.length, res.configuredCount + res.detectedCount + res.attentionCount)

  const byId = new Map(res.clients.map(c => [c.id, c]))
  assert.equal(byId.get('codex')?.status, 'configured')
  assert.equal(byId.get('junie-cli')?.status, 'configured')
  assert.equal(byId.get('jetbrains-ai')?.status, 'configured')

  for (const id of [
    'claude-code', 'cursor', 'nanobot', 'forgecode', 'cline', 'codewhale',
    'opencode', 'crush', 'kilo-code', 'roo-code', 'trae', 'vscode-copilot', 'antigravity',
  ] as McpClient[]) {
    const row = byId.get(id)
    assert.ok(row, `expected ${id} to be detected`)
    assert.equal(row.status, 'detected', id)
    assert.equal(row.writable, FILE_CLIENTS.includes(id), id)
    assert.ok(row.command.includes(`init --client ${id}`), id)
    assert.ok(row.matchedPaths.length > 0, id)
  }

  // Antigravity ~/.gemini/config must not falsely mark gemini-cli as detected
  assert.equal(byId.has('gemini-cli'), false)

  // Attention statuses
  assert.equal(byId.get('mimo-code')?.status, 'attention')
  assert.equal(byId.get('continue')?.status, 'attention')
  assert.equal(byId.get('qwen-code')?.status, 'attention')
  assert.ok(byId.get('mimo-code')!.advice.some(a => /mimocode\.json and mimocode\.jsonc/.test(a)))
  assert.ok(byId.get('continue')!.advice.some(a => /- name:/.test(a)))

  // Claude Code wrong-location settings.json is flagged as attention
  put('.claude/settings.json', JSON.stringify({ mcpServers: { 'dsh-bridge': { command: secret, args: ['/opt/dsh-bridge.mjs'] } } }))
  const wrongClaude: DetectJson = JSON.parse(runInit(['--detect', '--json', '--lang', 'en']).stdout)
  assert.equal(wrongClaude.clients.find(c => c.id === 'claude-code')?.status, 'attention')
  assert.ok(wrongClaude.clients.find(c => c.id === 'claude-code')!.matchedPaths.length > 0)

  // Platform-specific detection (--platform posix vs win32)
  mk('~/.config/goose')
  mk('~/.config/nanocoder')
  mk('%APPDATA%/Block/goose')
  mk('%APPDATA%/nanocoder')
  const posixData: DetectJson = JSON.parse(runInit(['--detect', '--json', '--platform', 'posix', '--lang', 'en']).stdout)
  assert.equal(posixData.clients.find(c => c.id === 'goose')?.status, 'detected')
  assert.equal(posixData.clients.find(c => c.id === 'nanocoder')?.status, 'detected')
  const winData: DetectJson = JSON.parse(runInit(['--detect', '--json', '--platform', 'win32', '--lang', 'en']).stdout)
  assert.equal(winData.clients.find(c => c.id === 'goose')?.status, 'detected')
  assert.equal(winData.clients.find(c => c.id === 'nanocoder')?.status, 'detected')

  // doctor --clients --detected returns only active/detected/attention clients and supports --client filter
  const docAll: DoctorClientsJson = JSON.parse(runDoctor(['--clients', '--detected', '--json', '--lang', 'en']).stdout)
  assert.equal(docAll.detectedOnly, true)
  const docIds = new Set(docAll.clients.map(c => c.id))
  for (const id of ['codex', 'cursor', 'mimo-code', 'continue', 'qwen-code', 'claude-code'] as McpClient[]) {
    assert.ok(docIds.has(id), `doctor --clients --detected missing ${id}`)
  }
  assert.equal(docIds.has('iflow'), false)
  assert.equal(docIds.has('command-code'), false)
  assert.equal(docIds.has('t3'), false)

  const docFiltered: DoctorClientsJson = JSON.parse(
    runDoctor(['--clients', '--detected', '--client', 'codex,cursor,iflow', '--json', '--lang', 'en']).stdout,
  )
  assert.equal(docFiltered.detectedOnly, true)
  assert.deepEqual(docFiltered.clients.map(c => c.id), ['codex', 'cursor'])
})

fixture('init --detect formats commands for --remembered, --profile auto|<name>, --write hints, and bilingual help', ({ mk, put, runInit, runDoctor }) => {
  mk('~/.cursor')
  mk('~/.config/goose')
  put('~/.claude.json', '{}')

  const defaults = {
    runtime: { command: '/bin/node', runAsNode: false },
    entryPath: '/opt/dsh-bridge.mjs',
    dshHome: '/data',
    customHome: false,
    windows: false,
  }

  for (const [flags, checkCmd] of [
    [[], (id: string, cmd: string) => {
      assert.ok(cmd.includes(`init --client ${id}`))
      assert.ok(!cmd.includes('--remembered'))
      assert.ok(!cmd.includes('--profile'))
    }],
    [['--remembered'], (id: string, cmd: string) => {
      assert.ok(cmd.includes(`init --client ${id} --remembered`))
      assert.ok(!cmd.includes('--profile'))
    }],
    [['--remembered', '--profile', 'auto'], (id: string, cmd: string) => {
      assert.ok(cmd.includes(`init --client ${id} --remembered --profile ${id}`))
    }],
    [['--profile', 'auto'], (id: string, cmd: string) => {
      assert.ok(cmd.includes(`init --client ${id} --remembered --profile ${id}`))
    }],
    [['--profile', 'team_1'], (id: string, cmd: string) => {
      assert.ok(cmd.includes(`init --client ${id} --remembered --profile team_1`))
    }],
  ] as const) {
    const out: DetectJson = JSON.parse(runInit(['--detect', '--json', '--platform', 'posix', '--lang', 'en', ...flags]).stdout)
    assert.ok(out.detectedCount >= 3)
    for (const c of out.clients) {
      checkCmd(c.id, c.command)
      assert.ok(c.command.includes('--platform posix'), 'explicit --platform must be preserved in printed command')
      // Every generated command must be immediately runnable by planClientInit
      const argv = c.command.split(' ').slice(3)
      const planned = planClientInit(argv, defaults)
      assert.equal(typeof planned, 'string')
    }
  }

  // Text mode grouping, --write hints only for writable clients, and zero Han chars in English
  for (const lang of ['zh', 'en'] as const) {
    const text = runInit(['--detect', '--platform', 'posix', '--lang', lang]).stdout
    assert.equal(han.test(text), lang === 'zh')
    assert.ok(text.includes('cursor'))
    assert.ok(text.includes('goose'))
    assert.ok(text.includes('--write'))
    // People copy a whole line, so a command line holds the command and nothing else.
    const lines = text.split('\n')
    const commands = lines.filter(l => l.includes('node dsh-bridge.mjs init --client'))
    assert.ok(commands.some(l => l.includes('--client goose')) && commands.some(l => l.includes('--client cursor')))
    for (const line of commands) assert.match(line, /^ {4}node dsh-bridge\.mjs( [a-z0-9-]+)+$/)
    const hint = lines.filter(l => l.includes('--write'))
    assert.equal(hint.length, 1)
    assert.ok(hint[0]!.includes('Cursor') && !hint[0]!.includes('Goose'), 'only clients whose file can be edited')
  }

  // Help texts and argument validation
  for (const lang of ['zh', 'en'] as const) {
    const initHelp = runInit(['--help', '--lang', lang]).stdout
    assert.equal(han.test(initHelp), lang === 'zh')
    assert.ok(initHelp.includes('--detect'))
    const docHelp = runDoctor(['--help', '--lang', lang]).stdout
    assert.equal(han.test(docHelp), lang === 'zh')
    assert.ok(docHelp.includes('--detected'))
  }

  for (const bad of [
    ['--detect', '--client', 'cursor'],
    ['--detect', '--write'],
    ['--detect', '--profile', 'BAD!'],
    ['--detect', '--profile', 'con'],
    ['--detect', '--platform', 'macos'],
    ['--client', 'cursor', '--json'],
  ]) {
    runInit(bad, 2)
  }
  for (const badDoc of [
    ['--detected', '--remembered'],
    ['--clients', '--detected', '--remembered'],
    ['--report', '--detected'],
  ]) {
    const r = runDoctor([...badDoc, '--json', '--lang', 'en'], 2)
    assert.equal(JSON.parse(r.stdout).state, 'usage')
    assert.equal(han.test(r.stdout), false)
  }
})

fixture('refuses to follow symlinks or junctions pointing outside home or project', ({ root, home, runInit, runDoctor }) => {
  const outside = join(root, 'outside-dir')
  mkdirSync(outside, { recursive: true })
  writeFileSync(join(outside, 'config.toml'), `[mcp_servers.dsh-bridge]\ncommand = "${secret}"\nargs = ["/opt/dsh-bridge.mjs"]\n`, 'utf8')
  writeFileSync(join(outside, 'mcp.json'), JSON.stringify({ mcpServers: { 'dsh-bridge': { command: secret } } }), 'utf8')

  const linkType = process.platform === 'win32' ? 'junction' : 'dir'
  symlinkSync(outside, join(home, '.cursor'), linkType)
  symlinkSync(outside, join(home, '.codex'), linkType)

  const detect: DetectJson = JSON.parse(runInit(['--detect', '--json', '--lang', 'en']).stdout)
  // ~/.cursor junction must NEVER be followed or marked as detected
  assert.equal(detect.clients.find(c => c.id === 'cursor'), undefined)
  // ~/.codex junction must fail closed as attention/unknown, never configured and never reading outside config.toml
  const codex = detect.clients.find(c => c.id === 'codex')
  assert.equal(codex?.status, 'attention')
  assert.deepEqual(codex?.visibleAt, [])

  const doc: DoctorClientsJson = JSON.parse(runDoctor(['--clients', '--detected', '--json', '--lang', 'en']).stdout)
  assert.equal(doc.clients.find(c => c.id === 'cursor'), undefined)
  assert.equal(doc.clients.find(c => c.id === 'codex')?.status, 'unknown')
})

test('parseContinueYaml resolves unquoted float-like keys like .5 to match yaml@2.9.1', () => {
  // Unquoted .5 key resolves to "0.5" in YAML 1.2 Core Schema (matching yaml@2.9.1),
  // whereas quoted ".5" / '.5' remain ".5", and duplicate canonical keys (.5 + 0.5) are rejected.
  assert.deepEqual(parseContinueYaml('.5: a\n'), Object.assign(Object.create(null), { '0.5': 'a' }))
  assert.deepEqual(parseContinueYaml('{.5: a}\n'), Object.assign(Object.create(null), { '0.5': 'a' }))
  assert.deepEqual(parseContinueYaml('".5": a\n'), Object.assign(Object.create(null), { '.5': 'a' }))
  assert.deepEqual(parseContinueYaml("'.5': a\n"), Object.assign(Object.create(null), { '.5': 'a' }))
  assert.deepEqual(parseContinueYaml('.5: a\n".5": b\n'), Object.assign(Object.create(null), { '0.5': 'a', '.5': 'b' }))
  assert.throws(() => parseContinueYaml('.5: a\n0.5: b\n'))
  assert.throws(() => parseContinueYaml('{.5: a, 0.5: b}\n'))
  assert.deepEqual(parseContinueYaml('1.0: x\n0x10: y\n0o10: z\nTrue: t\n.inf: p\n-.inf: n\n.nan: q\n'),
    Object.assign(Object.create(null), { '1': 'x', '16': 'y', '8': 'z', true: 't', Infinity: 'p', '-Infinity': 'n', NaN: 'q' }))
  assert.throws(() => parseContinueYaml('null: a\n'))
})

fixture('audit regressions: shared .mcp.json, non-CLI ~/.gemini, generic ~/.config/mcp/mcp.json and Codex dedup', ({ mk, put, runInit, runDoctor }) => {
  // 1) Non-CLI ~/.gemini (Antigravity layout) and generic ~/.config/mcp/mcp.json: detects antigravity only, NEVER gemini-cli or pi
  mk('~/.gemini/antigravity-cli')
  mk('~/.gemini/config')
  mk('~/.gemini/sandbox')
  put('~/.config/mcp/mcp.json', JSON.stringify({ mcpServers: { other: { command: 'echo' } } }))
  const clean: DetectJson = JSON.parse(runInit(['--detect', '--json', '--lang', 'en']).stdout)
  assert.deepEqual(clean.clients.map(c => [c.id, c.status]), [['antigravity', 'detected']])
  const cleanDoc: DoctorClientsJson = JSON.parse(runDoctor(['--clients', '--detected', '--json', '--lang', 'en']).stdout)
  assert.deepEqual(cleanDoc.clients.map(c => c.id), ['antigravity'])

  // 2) Only ~/.claude + project .mcp.json containing dsh-bridge: must attribute ONLY to claude-code, never forgecode/pi/nanocoder/nanoclaw
  mk('~/.claude')
  put('.mcp.json', JSON.stringify({ mcpServers: { 'dsh-bridge': { command: 'node', args: ['/opt/dsh-bridge.mjs'] } } }))
  const sharedValid: DetectJson = JSON.parse(runInit(['--detect', '--json', '--lang', 'en']).stdout)
  assert.deepEqual(sharedValid.clients.map(c => [c.id, c.status]), [['claude-code', 'configured'], ['antigravity', 'detected']])
  const sharedValidDoc: DoctorClientsJson = JSON.parse(runDoctor(['--clients', '--detected', '--json', '--lang', 'en']).stdout)
  assert.deepEqual(sharedValidDoc.clients.map(c => c.id), ['claude-code', 'antigravity'])

  // 3) Malformed project .mcp.json must attribute ONLY to claude-code, not other clients sharing .mcp.json
  put('.mcp.json', '{ malformed json')
  const sharedBroken: DetectJson = JSON.parse(runInit(['--detect', '--json', '--lang', 'en']).stdout)
  assert.deepEqual(sharedBroken.clients.map(c => [c.id, c.status]), [['claude-code', 'attention'], ['antigravity', 'detected']])
  const sharedBrokenDoc: DoctorClientsJson = JSON.parse(runDoctor(['--clients', '--detected', '--json', '--lang', 'en']).stdout)
  assert.deepEqual(sharedBrokenDoc.clients.map(c => c.id), ['claude-code', 'antigravity'])

  // 4) Damaged ~/.codex/config.toml (without CODEX_HOME) must deduplicate matchedPaths and not list both $CODEX_HOME and ~/.codex
  put('~/.codex/config.toml', 'not = [valid toml')
  const codexBroken: DetectJson = JSON.parse(runInit(['--detect', '--json', '--lang', 'en']).stdout)
  const codexRow = codexBroken.clients.find(c => c.id === 'codex')!
  assert.equal(codexRow.status, 'attention')
  assert.deepEqual(codexRow.matchedPaths, ['~/.codex/config.toml'])

  // 5) Actual ~/.gemini/settings.json still detects gemini-cli cleanly
  put('~/.gemini/settings.json', '{}')
  const withGemini: DetectJson = JSON.parse(runInit(['--detect', '--json', '--lang', 'en']).stdout)
  assert.equal(withGemini.clients.find(c => c.id === 'gemini-cli')?.status, 'detected')
})
