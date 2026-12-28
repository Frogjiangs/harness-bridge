/** doctor --report runs as a real child process against synthetic homes. All secrets below are made up. */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { CLIENT_CONNECT_CATALOG } from '../src/client-catalog.ts'
import { runPeerCli } from '../src/peer-cli.ts'
import { loadDevice, saveDevice } from '../src/remembered-device.ts'

// 命令行默认跟随系统语言。下面核对的是中文，所以在这里写明，不看机器碰巧用什么语言。
process.env.HB_LANG = 'zh'

const test: (name: string, body: () => void | Promise<void>, timeout?: number) => void =
  process.env.VITEST ? (await import('vitest')).it : (name, body) => { void nodeTest(name, body) }
const nodeTest = process.env.VITEST ? undefined! : (await import('node:test')).test

const doctor = fileURLToPath(new URL('../scripts/doctor.mjs', import.meta.url))
const HAN = /\p{Script=Han}/u
const USER = 'marigold-private'
const SESSION = '0f7c2d9e-51ab-4c3d-9e8f-a1b2c3d4e5f6'
// Assembled here so that no scanner mistakes the file for a leaked credential.
const API_KEY = ['sk', 'ant', 'api03', 'Zq7'.repeat(12)].join('-')
const BEARER = 'Bearer ' + 'tK9x'.repeat(10)
const HEX = 'c0ffee12'.repeat(8)
const CHAT = 'PRIVATE_CHAT_BODY please ship the quarterly numbers'
const PAIR_CODE = '739164'
const PEER = 'peer-saffron-node'
const SOCKET = '/run/user/1000/saffron.sock'
const VALUE = 'SYNTHETIC_ENV_VALUE'
const HEX_LIKE = /c0ffee|saffron/
const decoys = [USER, SESSION, API_KEY, BEARER, HEX, CHAT, PAIR_CODE, PEER, SOCKET, VALUE]

type Report = {
  format: string; notice: string; generatedAt: string
  environment: { bridge: string; node: string; platform: string; arch: string; dshHome: string; dshHomeFound: boolean }
  host: { running: string; activation: string; version: string | null; smartFlash: boolean | null; state: string; code: string; next: string }
  grants: {
    remembered: boolean; defaultBroken: boolean; namedProfiles: number | null; brokenProfiles: number | null
    profiles?: { name: string; broken: boolean }[]
  }
  clients: {
    checked: number; counts: Record<string, number>
    listed: { id: string; status: string; paths: string[]; advice: number; reasons: string[] }[]
  }
  peers: { status: string; pairs: number | null; pendingRevocations: number | null }
}

function assertPrivate(text: string, extra: string[] = []) {
  const flat = text.toLowerCase()
  for (const decoy of [...decoys, ...extra]) {
    const bytes = Buffer.from(decoy)
    const forms = [decoy, decoy.replaceAll('\\', '/'), JSON.stringify(decoy).slice(1, -1), encodeURIComponent(decoy),
      bytes.toString('base64'), bytes.toString('base64url'), bytes.toString('hex'), [...decoy].reverse().join('')]
    for (const form of forms) assert.ok(!flat.includes(form.toLowerCase()), 'leaked: ' + form)
  }
}

/** Every path with its bytes, so any write, lock file or leftover shows up. */
function tree(dir: string, at = ''): Record<string, string> {
  const out: Record<string, string> = {}
  for (const name of readdirSync(join(dir, at)).sort()) {
    const path = at + '/' + name, st = lstatSync(join(dir, path))
    out[path] = st.isDirectory() ? 'dir' : st.isFile() ? readFileSync(join(dir, path)).toString('base64') : 'link'
    if (st.isDirectory()) Object.assign(out, tree(dir, path))
  }
  return out
}

function makeBox(root: string) {
  const home = join(root, 'Users', USER), cwd = join(root, 'project'), dsh = join(home, '.dsh')
  mkdirSync(home, { recursive: true })
  mkdirSync(cwd)
  const env: NodeJS.ProcessEnv = {
    SystemRoot: process.env.SystemRoot, HB_LANG: 'zh', HOME: home, USERPROFILE: home, USERNAME: USER, USER, LOGNAME: USER,
    APPDATA: join(root, 'app'), LOCALAPPDATA: join(root, 'local'), XDG_CONFIG_HOME: join(home, '.config'),
    ANTHROPIC_API_KEY: API_KEY, TEMP: root, TMP: root, TMPDIR: root,
  }
  const state = join(dsh, 'state', 'harness-bridge')
  const peers = join(home, '.harness-bridge', 'peers')
  function write(path: string, value: string) {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    writeFileSync(path, value, { mode: 0o600 })
    return path
  }
  // Every child gets this synthetic home. The real one, and any real DSH data, is never read.
  function spawn(args: string[], locked: boolean) {
    // Locked: no write permission and no permission to start another process.
    const child = spawnSync(process.execPath, [...(locked ? ['--permission', '--allow-fs-read=*'] : []), doctor, ...args],
      { env, cwd, encoding: 'utf8', windowsHide: true, timeout: 20_000 })
    assert.ifError(child.error)
    assertPrivate(child.stdout + child.stderr, [root])
    return child
  }
  function run(args: string[], status = 0) {
    const child = spawn(args, true)
    assert.equal(child.status, status, child.stderr || child.stdout)
    assert.equal(child.stderr, '')
    return child.stdout
  }
  return {
    root, home, cwd, dsh, state, peers, env, write, run,
    report: (...args: string[]): Report => JSON.parse(run(['--report', '--json', ...args])),
    save: (out: string, ...args: string[]) => spawn(['--report', '--out', out, ...args], false),
    activation: (fields: object = {}) => write(join(state, 'activation.json'), JSON.stringify({
      bridgeVersion: '0.5.18', flashAvailable: true, capabilities: [], pid: process.pid, at: Date.now(), phase: 'ready', ...fields,
    })),
    async pair() {
      const code = await runPeerCli(['pair', '--dir', peers, '--peer', PEER, '--direction', 'both', '--workspace', cwd,
        '--billing', 'local', '--json'], { privateDirVerified: true, deviceKey: Buffer.from(HEX, 'hex'), stdout() {} })
      assert.equal(code, 0)
      return join(peers, 'pair.sqlite')
    },
  }
}

function fixture(name: string, body: (box: ReturnType<typeof makeBox>) => void | Promise<void>) {
  test(name, async () => {
    const root = mkdtempSync(join(tmpdir(), 'doctor-report-'))
    try { await body(makeBox(root)) } finally { rmSync(root, { recursive: true, force: true, maxRetries: 3 }) }
  }, 60_000)
}

fixture('a fully populated machine shares facts but none of its secrets, in any format or language', async box => {
  const { home, cwd, state, peers, write, activation, pair, report, run, root } = box
  activation({ sessionId: SESSION, pairingCode: PAIR_CODE, note: CHAT, token: HEX, capabilities: [{ id: 'smart-flash.subscriptions', available: true, version: HEX }] })
  saveDevice(state, SESSION, true)
  saveDevice(state, SESSION, false, { profile: 'zephyr-desk' })
  write(join(state, 'profiles', 'broken-zephyr', 'paired-device.v1.json'), `{"key":"${HEX}","sessionId":"${SESSION}"`)
  const keys = [loadDevice(state)!, loadDevice(state, 'zephyr-desk')!].flatMap(d => [d.id, d.key.toString('base64url'), d.key.toString('hex')])
  const server = { command: API_KEY, args: ['/fixture/dsh-bridge.mjs', SOCKET], env: { AUTH: BEARER, OTHER: VALUE } }
  const config = JSON.stringify({ mcpServers: { 'dsh-bridge': server, other: { headers: { Authorization: BEARER } } }, note: CHAT })
  write(join(home, '.claude.json'), config)
  write(join(home, '.qoder', 'settings.json'), JSON.stringify({ mcpServers: { [API_KEY]: { ...server, disabled: true } } }))
  write(join(cwd, '.cursor', 'mcp.json'), '{ broken ' + API_KEY)
  const database = await pair()
  const db = new DatabaseSync(database)
  db.prepare("UPDATE grants SET pending=1, revoked=1 WHERE id='reverse'").run()
  db.close()

  const before = tree(root)
  for (const args of [['--lang', 'zh'], ['--lang', 'en'], ['--json', '--lang', 'zh'], ['--json', '--lang', 'en']]) {
    const text = run(['--report', ...args])
    assertPrivate(text, [...keys, 'zephyr', cwd, peers])
    assert.equal(HAN.test(text), args.includes('zh'), args.join(' '))
    assert.match(text, args.includes('zh') ? /此报告已自动脱敏，不含密钥、会话 ID、聊天正文与本机用户名，提交 Issue 前仍建议人工复查。/ : /redacted.*review/i)
  }
  const r = report('--lang', 'en')
  assert.equal(r.format, 'dsh-bridge.doctor-report/1')
  assert.ok(!('live' in r))
  assert.equal(new Date(r.generatedAt).toISOString(), r.generatedAt)
  assert.equal(r.environment.node, process.versions.node)
  assert.equal(r.environment.arch, process.arch)
  assert.equal(r.environment.dshHome, '<HOME>/.dsh')
  assert.equal(r.environment.dshHomeFound, true)
  assert.deepEqual({ ...r.host, next: undefined, state: undefined },
    { running: 'yes', activation: 'loaded', version: '0.5.18', smartFlash: true, code: 'link_untested', next: undefined, state: undefined })
  // Once the same report carries a live check, "run --remembered" is advice already taken.
  const live = spawnSync(process.execPath, ['--input-type=module', '-e', `
    const { doctorReport } = await import(${JSON.stringify(new URL('../src/doctor-report.ts', import.meta.url).href)})
    const next = connected => doctorReport({ home: ${JSON.stringify(box.dsh)}, locale: 'zh', live: { connected }, view: () => ({ state: 'unpaired', next: 'x' }) }).host
    console.log(JSON.stringify([true, false].map(next).map(h => h.code + h.next)))`], { env: box.env, cwd, encoding: 'utf8', windowsHide: true, timeout: 20_000 })
  assert.deepEqual(JSON.parse(live.stdout), Array(2).fill('link_tested以本报告里的连接诊断为准。'), live.stderr)
  assert.match(r.host.next, /--remembered/)
  assert.deepEqual(r.grants, { remembered: true, defaultBroken: false, namedProfiles: 1, brokenProfiles: 1 })
  assert.deepEqual(r.peers, { status: 'configured', pairs: 1, pendingRevocations: 1 })
  const byId = Object.fromEntries(r.clients.listed.map(c => [c.id, c]))
  assert.deepEqual(byId['claude-code'], { id: 'claude-code', status: 'config_visible', paths: ['~/.claude.json'], advice: 0, reasons: [] })
  assert.deepEqual(byId.qoder, { id: 'qoder', status: 'disabled', paths: ['~/.qoder/settings.json'], advice: 1, reasons: ['disabled'] })
  assert.deepEqual(byId.cursor, { id: 'cursor', status: 'unknown', paths: ['.cursor/mcp.json'], advice: 1, reasons: ['unreadable'] })
  assert.deepEqual(tree(root), before)
})

fixture('a fresh machine with nothing configured still gets a complete report', ({ report, run, root }) => {
  const r = report()
  assert.equal(r.clients.checked, CLIENT_CONNECT_CATALOG.length)
  assert.equal(Object.values(r.clients.counts).reduce((a, b) => a + b), r.clients.checked)
  assert.deepEqual(Object.keys(r.clients.counts), ['config_visible', 'disabled', 'manual_only', 'unknown', 'not_found'])
  assert.equal(r.clients.counts.config_visible + r.clients.counts.disabled + r.clients.counts.unknown, 0)
  assert.ok(r.clients.listed.every(c => c.status === 'manual_only'))
  assert.equal(r.clients.listed.length, r.clients.counts.manual_only)
  assert.equal(r.environment.dshHomeFound, false)
  assert.deepEqual([r.host.running, r.host.activation, r.host.version, r.host.smartFlash, r.host.code],
    ['unknown', 'absent', null, null, 'host_unconfirmed'])
  assert.deepEqual(r.grants, { remembered: false, defaultBroken: false, namedProfiles: 0, brokenProfiles: 0 })
  assert.deepEqual(r.peers, { status: 'not_configured', pairs: 0, pendingRevocations: 0 })
  assert.match(run(['--report']), /^# Harness Bridge 排障报告\n/)
  const en = run(['--report', '--lang', 'en'])
  assert.match(en, /^# Harness Bridge troubleshooting report\n/)
  assert.doesNotMatch(en, HAN)
  assert.deepEqual(Object.keys(tree(root)), ['/Users', '/Users/' + USER, '/project'])
})

fixture('host evidence distinguishes stopped, closed, damaged and Flash-less hosts, and never echoes the record', ({ activation, report, run, state, write }) => {
  const seen = (fields: object) => {
    activation(fields)
    const text = run(['--report', '--json', '--client', 'zed', '--lang', 'en'])
    assert.doesNotMatch(text, HAN)
    if ('bridgeVersion' in fields && HEX_LIKE.test(String(fields.bridgeVersion))) assert.ok(!text.includes(String(fields.bridgeVersion)))
    const { running, activation: status, version, smartFlash, code } = (JSON.parse(text) as Report).host
    return [running, status, version, smartFlash, code]
  }
  assert.deepEqual(seen({}), ['yes', 'loaded', '0.5.18', true, 'unpaired'])
  assert.deepEqual(seen({ flashAvailable: false }), ['yes', 'loaded', '0.5.18', false, 'flash_unavailable'])
  assert.deepEqual(seen({ phase: 'closed' }), ['yes', 'closed', '0.5.18', null, 'host_not_loaded'])
  assert.deepEqual(seen({ at: 1 }), ['no', 'exited', null, null, 'host_unreachable'])
  assert.deepEqual(seen({ pid: 'x' }), ['unknown', 'unreadable', null, null, 'host_unconfirmed'])
  // The record's version field accepts 64 loose characters. The report only prints a release number.
  for (const bridgeVersion of [HEX, 'saffron-secret', '0.5.18-' + HEX.slice(0, 24)]) {
    assert.deepEqual(seen({ bridgeVersion }), ['yes', 'loaded', null, true, 'unpaired'])
  }
  assert.equal(seen({ bridgeVersion: '0.6.0-rc.1' })[2], '0.6.0-rc.1')
  write(join(state, 'paired-device.v1.json'), '{"key":"' + HEX)
  assert.deepEqual(report().grants, { remembered: false, defaultBroken: true, namedProfiles: 0, brokenProfiles: 0 })
})

fixture('--client narrows the list, accepts aliases and shows a selected client even when absent', ({ home, cwd, write, report, run }) => {
  const entry = { command: API_KEY, args: ['dsh-bridge.mjs'] }
  const save = (path: string, server: object) => write(path, JSON.stringify({ mcpServers: { bridge: server } }))
  save(join(home, '.pi', 'agent', 'mcp.json'), { ...entry, lifecycle: 'lazy' })
  save(join(home, '.junie', 'mcp', 'mcp.json'), entry)
  save(join(home, '.claude', 'settings.json'), entry)
  save(join(home, '.iflow', 'settings.json'), entry)
  save(join(home, '.deepseek', 'mcp.json'), entry)
  save(join(cwd, '.codewhale', 'mcp.json'), entry)
  const { clients } = report('--client', 'claude,PI-mono', '--client', 'junie,iflow-cli,codewhale,zed,command-code')
  assert.equal(clients.checked, 7)
  assert.deepEqual(Object.fromEntries(clients.listed.map(c => [c.id, [c.status, c.reasons]])), {
    'claude-code': ['not_found', ['wrong_location']],
    pi: ['config_visible', ['lifecycle']],
    iflow: ['config_visible', ['retired']],
    'junie-cli': ['config_visible', ['timeout']],
    'command-code': ['manual_only', ['manual_check']],
    codewhale: ['config_visible', ['legacy_location', 'project_approval']],
    zed: ['not_found', []],
  })
  const text = run(['--report', '--client', 'zed'])
  assert.match(text, /`zed` \| `not_found`/)
  assert.doesNotMatch(text, /`pi`/)
  assert.match(run(['--report', '--client', 'no-such-tool', '--lang', 'en'], 2), /client ID or alias/)
})

fixture('custom DSH homes are never copied into a shared report', ({ home, root, env, report, run, write }) => {
  for (const path of [home, '~/apps', join(home, 'apps', 'dsh-data'), join(root, 'elsewhere'), home + '-sibling', join(home, 'bowen-dsh')]) {
    assert.equal(report('--dsh-home', path).environment.dshHome, '<DSH_HOME>')
  }
  assert.match(run(['--report', '--dsh-home', '~/bowen-dsh']), /<DSH_HOME>.*自定义/)
  assert.doesNotMatch(run(['--report', '--lang', 'en', '--dsh-home', join(home, '资料')]), HAN)
  // The option selects the records. The environment is the default.
  write(join(home, 'one', 'state', 'harness-bridge', 'activation.json'), 'damaged')
  assert.equal(report('--dsh-home', join(home, 'one')).host.activation, 'unreadable')
  env.DSH_HOME = join(home, 'one')
  assert.equal(report().host.activation, 'unreadable')
  assert.equal(report('--dsh-home', join(home, 'two')).host.activation, 'absent')
})

fixture('opt-in profile details include their status but never directory names', ({ state, report, run }) => {
  for (const profile of ['zephyr-desk', USER, 'k' + HEX.slice(0, 20), 'sk-abc999']) saveDevice(state, SESSION, true, { profile })
  assert.equal(report().grants.profiles, undefined)
  assert.ok(!run(['--report']).includes('zephyr'))
  const { grants } = report('--include-profile-names')
  assert.equal(grants.namedProfiles, 4)
  assert.deepEqual(grants.profiles!.map(p => p.name), ['profile-1', 'profile-2', 'profile-3', 'profile-4'])
  const text = run(['--report', '--include-profile-names', '--lang', 'en'])
  assert.doesNotMatch(text, /zephyr-desk|sk-abc999/)
  assert.match(text, /profile-1/)
})

fixture('peer counts come from the real pairing file, and damage or live use degrades without touching it', async ({ peers, pair, report, root }) => {
  const database = await pair()
  let before = tree(root)
  assert.deepEqual(report().peers, { status: 'configured', pairs: 1, pendingRevocations: 0 })
  assert.deepEqual(tree(root), before)
  const unavailable = { status: 'unavailable', pairs: null, pendingRevocations: null }
  const journal = database + '-journal'
  writeFileSync(journal, HEX)
  before = tree(root)
  assert.deepEqual(report().peers, unavailable)
  assert.deepEqual(tree(root), before)
  rmSync(journal)
  writeFileSync(database, 'SQLite format 3\0' + API_KEY)
  before = tree(root)
  assert.deepEqual(report().peers, unavailable)
  assert.deepEqual(tree(root), before)
  writeFileSync(database, '')
  assert.deepEqual(report().peers, { status: 'not_configured', pairs: 0, pendingRevocations: 0 })
  rmSync(peers, { recursive: true })
  writeFileSync(peers, 'not a folder')
  assert.deepEqual(report().peers, unavailable)
})

fixture('--out saves Markdown or JSON to a new file and never replaces an existing one', ({ cwd, root, save }) => {
  const md = save('report.md', '--lang', 'en')
  assert.equal(md.status, 0, md.stderr || md.stdout)
  assert.doesNotMatch(md.stdout, HAN)
  assert.match(readFileSync(join(cwd, 'report.md'), 'utf8'), /^# Harness Bridge troubleshooting report\n[\s\S]+[^\n]\n$/)
  const json = save(join(root, 'report.json'), '--json')
  assert.equal(json.status, 0, json.stderr || json.stdout)
  assert.equal(JSON.parse(json.stdout).state, 'report_saved')
  assert.equal(JSON.parse(readFileSync(join(root, 'report.json'), 'utf8')).format, 'dsh-bridge.doctor-report/1')
  for (const file of ['report.md', join(root, 'report.json')]) assertPrivate(readFileSync(join(file === 'report.md' ? cwd : '', file), 'utf8'), [root])
  const before = tree(root)
  assert.deepEqual(Object.keys(before).filter(p => /report/i.test(p)), ['/project/report.md', '/report.json'])
  for (const out of ['report.md', join('missing', 'report.md')]) assert.equal(save(out).status, 1)
  assert.deepEqual(tree(root), before)
})

fixture('--out refuses DSH and peer data, protected names and links that lead there', async ({ home, cwd, dsh, state, peers, root, env, write, pair, save }) => {
  saveDevice(state, SESSION, true)
  await pair()
  const other = join(home, 'other-dsh')
  write(join(other, 'settings.json'), CHAT)
  env.DSH_HOME = other
  symlinkSync(state, join(cwd, 'shortcut'), 'junction')
  symlinkSync(cwd, join(state, 'escape'), 'junction')
  write(join(cwd, 'paired-device.v1.json'), HEX)
  const before = tree(root)
  const third = join(root, 'third-dsh')
  mkdirSync(third)
  before['/third-dsh'] = 'dir'
  const refuse = (folder: RegExp | undefined, out: string, ...extra: string[]) => {
    const child = save(out, '--json', '--lang', 'en', '--client', 'zed', ...extra)
    assert.equal(child.status, 1, out + child.stdout)
    const { state: code, summary } = JSON.parse(child.stdout) as { state: string; summary: string }
    assert.equal(code, 'report_refused', out)
    assert.match(summary, folder ?? /file name is not allowed/, out)
    assert.doesNotMatch(child.stdout, HAN)
  }
  // DSH_HOME points elsewhere, so only the default location protects these. --dsh-home protects a third.
  const inside = /inside DSH or peer data/
  for (const out of [join(state, 'report.md'), join(state, 'escape', 'report.md'), join(state, 'activation.json'), join(dsh, 'report.md'), join(peers, 'report.md'),
    join(home, '.harness-bridge', 'report.json'), join('shortcut', 'report.md')]) refuse(inside, out)
  refuse(inside, join(other, 'report.md'), '--dsh-home', third)
  refuse(inside, join(third, 'report.md'), '--dsh-home', third)
  for (const out of [join(state, 'paired-device.v1.json'), join(peers, 'pair.sqlite'), 'paired-device.v1.json', 'Paired-Device.copy.md',
    'jobs.sqlite-wal', 'report', 'notes.json:report.md', 'con.md']) refuse(undefined, out)
  assert.deepEqual(tree(root), before)
})

fixture('options that belong to the report are refused elsewhere, and help covers both languages', ({ run, root, cwd }) => {
  for (const args of [['--out', 'x.md'], ['--dsh-home', root], ['--include-profile-names'], ['--clients', '--out', 'x.md'],
    ['--report', '--remembered', 'alias-0123456789abcdef01234567'], ['--report', '--remembered', '--result'], ['--report', '--status', 'job-1'], ['--report', '--export', 'x.json'], ['--report', '--out='],
    ['--report', '--dsh-home='], ['--report', 'extra']]) {
    assert.doesNotMatch(run([...args, '--lang', 'en'], 2), HAN)
  }
  assert.ok(!existsSync(join(cwd, 'x.md')))
  for (const lang of ['zh', 'en']) {
    const help = run(['--help', '--lang', lang])
    for (const option of ['--report', '--out', '--dsh-home', '--include-profile-names']) assert.ok(help.includes(option), option)
  }
})
