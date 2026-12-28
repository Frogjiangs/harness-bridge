/**
 * Config lifecycle for all 55 catalog clients, plus the three gateway-only names.
 *
 * init --dry-run → --write → --write again → doctor --clients → --remove → doctor --clients
 *
 * Three two-level factors (language, path style, existing or new file) are covered pairwise by
 * four variants, so the cost is 43 × 4 instead of 43 × 8. Each variant is one child process
 * with its own HOME, running the production modules. The packaged CLI and doctor then repeat
 * the same sequence once per file format, and check the exit code of every refusal.
 */
import assert from 'node:assert/strict'
import { fork, spawn, type ChildProcess } from 'node:child_process'
import {
  existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync,
} from 'node:fs'
import { availableParallelism, tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { CLIENT_CONNECT_CATALOG, type McpClient } from '../src/client-catalog.ts'
import { applyClientFile } from '../src/client-config-file.ts'
import { FILE_CLIENTS, planClientInit, type InitDefaults } from '../src/client-config-gen.ts'
import { clientLocations } from '../src/client-locations.ts'
import { clientReport } from '../src/doctor-clients.ts'

const self = fileURLToPath(import.meta.url)
const windows = process.platform === 'win32'
const width = windows ? 4 : Math.max(4, Math.min(24, availableParallelism()))
const han = /\p{Script=Han}/u
const secret = 'SYNTHETIC-PRIVATE-122'
const bridge = 'dsh-bridge'
const reason = (error: unknown) => error instanceof Error ? error.stack ?? error.message : String(error)

const catalog = CLIENT_CONNECT_CATALOG.map(client => client.id)
const manualClients = catalog.filter(id => !FILE_CLIENTS.includes(id))
// These two write to a file the user names. Doctor has no fixed location to look at.
const unlocated: readonly McpClient[] = ['windsurf', 't3']

type Locale = 'zh' | 'en'
type Variant = { locale: Locale; paths: 'posix' | 'win32'; file: 'existing' | 'new' }
const variants: Variant[] = [
  { locale: 'zh', paths: 'posix', file: 'existing' },
  { locale: 'en', paths: 'win32', file: 'existing' },
  { locale: 'zh', paths: 'win32', file: 'new' },
  { locale: 'en', paths: 'posix', file: 'new' },
]
const title = (v: Variant) => `${v.locale}, ${v.paths} paths, ${v.file} file`

/** The launch command being configured. Nothing at these paths is ever started. */
function defaults({ locale, paths }: Pick<Variant, 'locale' | 'paths'>): InitDefaults {
  const win = paths === 'win32'
  return {
    runtime: { command: win ? 'C:\\Program Files\\nodejs\\node.exe' : '/opt/node 24/bin/node', runAsNode: false },
    entryPath: win ? 'D:\\工具 #1\\dsh-bridge.mjs' : '/srv/工具 #1/dsh-bridge.mjs',
    dshHome: win ? 'C:\\Users\\测试\\.dsh' : '/home/测试/.dsh',
    customHome: true, windows: win, language: locale,
  }
}

// ---- One fresh home and project per client ----

type Place = { home: string; cwd: string; env: NodeJS.ProcessEnv; at: (file: string) => string }
function place(root: string): Place {
  const home = join(root, 'home'), cwd = join(root, 'project')
  mkdirSync(home, { recursive: true })
  mkdirSync(cwd)
  const env: NodeJS.ProcessEnv = {
    ...(windows ? { SystemRoot: process.env.SystemRoot } : {}),
    HOME: home, USERPROFILE: home, TMPDIR: root, TEMP: root, TMP: root, DSH_HOME: join(root, 'dsh'),
    APPDATA: join(root, 'roaming'), LOCALAPPDATA: join(root, 'local'),
    CODEX_HOME: join(root, 'codex'), KIMI_CODE_HOME: join(root, 'kimi'), COPILOT_HOME: join(root, 'copilot'),
  }
  // Expand the documented location by hand, independently of doctor's own resolver.
  const at = (file: string) => {
    const [head, ...rest] = file.split(/[\\/]/)
    if (head === '~') return join(home, ...rest)
    const name = /^(?:\$(\w+)|%(\w+)%)$/.exec(head)
    return name ? join(env[name[1] ?? name[2]]!, ...rest) : join(cwd, file)
  }
  return { home, cwd, env, at }
}

// The paths in defaults() describe the launch command, not the filesystem hosting doctor.
// place() sets these variables, and a client that has one set reads only that folder.
const locations = clientLocations(windows, zh => zh, { darwin: process.platform === 'darwin',
  env: { CODEX_HOME: '/set', KIMI_CODE_HOME: '/set', COPILOT_HOME: '/set' } })
const visibleTo = (file: string) => catalog.filter(id => locations[id].files.includes(file))

/** Which clients doctor reports, checked across the full catalog so that a false positive anywhere fails. */
function checkReport(report: ReturnType<typeof clientReport>, file: string | undefined, configured: boolean) {
  assert.equal(report.clients.length, catalog.length)
  const expected = configured && file ? visibleTo(file) : []
  for (const client of report.clients) {
    const status = expected.includes(client.id) ? 'config_visible'
      : locations[client.id].files.length ? 'not_configured' : 'manual_only'
    assert.equal(client.status, status, `doctor: ${client.id}`)
    assert.deepEqual(client.visibleAt, status === 'config_visible' ? [file] : [], `doctor: ${client.id}`)
    assert.deepEqual(client.unknownAt, [], `doctor: ${client.id}`)
  }
}

// ---- User content that has to survive byte for byte ----

/** The snippet before the first blank line of a preview is what a user would paste. */
const snippet = (preview: string) => preview.split('\n\n', 1)[0]

function siblingJson(value: unknown): unknown {
  // Follow the template down to the bridge entry and put another server in its place.
  const [[key, child]] = Object.entries(value as Record<string, unknown>)
  return key === bridge
    ? { other: { command: 'other', args: ['server.mjs'], env: { TOKEN: secret } } }
    : { [key]: siblingJson(child) }
}
function existing(id: McpClient, preview: string): string {
  switch (id) {
    case 'opencode': return JSON.stringify({ mcp: { other: { type: 'local', command: ['other'], environment: { TOKEN: secret } } } }) + '\n'
    case 'hermes': return ['# my agent', 'model: "a # b"', 'mcp_servers: # keep', '  other:', '    command: other',
      '    args: ["server.mjs"]', '    env:', `      TOKEN: ${secret}`, '# tail', 'memory: true', ''].join('\n')
    case 'codex': case 'grok-build': return ['# my agent', 'model = "a # b"', '', '[mcp_servers.other]', 'command = "other" # keep',
      'args = ["server.mjs"]', `env = { TOKEN = "${secret}" }`, '', '[projects."/a.b"]', 'trust_level = "trusted"', ''].join('\n')
    case 'zeroclaw': return ['# my agent', '[mcp] # keep', 'enabled = true', '', '[[mcp.servers]]', 'name = "other"',
      'command = "other"', `env = { TOKEN = "${secret}" }`, '', '[memory]', 'size = 1', ''].join('\n')
  }
  const text = JSON.stringify({ ...siblingJson(JSON.parse(snippet(preview))) as object, revision: 0 }, null, 4)
  // Beyond Number.MAX_SAFE_INTEGER. A JSON.parse and stringify round trip would change it.
  return text.replace('"revision": 0', '"revision": 9007199254740993122') + '\n'
}

// ---- In-process lifecycle, inside a child that owns its HOME ----

function lifecycle(root: string, id: McpClient, index: number, variant: Variant) {
  const { env, cwd, at } = place(root)
  Object.assign(process.env, env)
  process.chdir(cwd)
  const files = locations[id].files
  // MiMo reuses either existing name, but new user and project files default to JSONC.
  const offset = id === 'mimo-code' && variant.file === 'new' ? (index % 2) * 2 : index
  const file = files[offset % files.length] as string | undefined
  const path = file ? at(file) : join(cwd, 'chosen by user.json')
  mkdirSync(dirname(path), { recursive: true })
  const outputs: string[] = []
  const args = ['--client', id, ...(id === 'claude-code' ? ['--project'] : []), '--remembered', '--config', path]
  const init = (...action: string[]) => {
    const plan = planClientInit([...args, ...action], defaults(variant))
    assert.ok(typeof plan !== 'string')
    const text = applyClientFile(plan)
    outputs.push(text)
    return { text, preview: plan.preview }
  }
  const doctor = (configured: boolean) => {
    const report = clientReport(variant.locale)
    outputs.push(JSON.stringify(report))
    checkReport(report, file, configured)
  }
  const says = (text: string, zh: string, en: string) => assert.ok(text.includes(variant.locale === 'zh' ? zh : en), text)
  const listing = () => readdirSync(dirname(path)).sort()
  const backups = () => listing().filter(name => name.endsWith('.bak'))

  let original: string | undefined
  const preview = init('--dry-run')
  says(preview.text, '将添加', 'Would add')
  assert.deepEqual(listing(), [])
  if (variant.file === 'existing') {
    original = existing(id, preview.preview)
    // Windows editors save CRLF. Keep both line endings in the matrix.
    if (variant.paths === 'win32') original = original.replaceAll('\n', '\r\n')
    writeFileSync(path, original)
    says(init('--dry-run').text, '将添加', 'Would add')
    assert.equal(readFileSync(path, 'utf8'), original)
    assert.deepEqual(listing(), [basename(path)])
  }
  doctor(false)

  says(init('--write').text, '已添加', 'Added')
  const saved = readFileSync(path, 'utf8')
  assert.ok(saved.includes(JSON.stringify(defaults(variant).entryPath).slice(1, -1)))
  assert.ok(original === undefined || saved.includes(secret))
  const first = backups()
  assert.equal(first.length, original === undefined ? 0 : 1)
  if (original !== undefined) assert.equal(readFileSync(join(dirname(path), first[0]), 'utf8'), original)
  // Backups and new files may hold private settings. Only their owner can read them.
  if (!windows) for (const name of original === undefined ? listing() : first) {
    assert.equal(statSync(join(dirname(path), name)).mode & 0o777, 0o600, name)
  }

  const stat = () => { const s = statSync(path, { bigint: true }); return [s.ino, s.mtimeNs, s.size] }
  const before = stat()
  says(init('--write').text, '已匹配', 'Already configured')
  says(init('--dry-run').text, '已匹配', 'Already configured')
  assert.deepEqual(stat(), before)
  assert.deepEqual(backups(), first)
  doctor(true)

  says(init('--remove').text, '已移除', 'Removed')
  const removed = readFileSync(path, 'utf8')
  if (original !== undefined) assert.equal(removed, original)
  else assert.ok(!removed.includes(bridge), removed)
  assert.equal(backups().length, first.length + 1)
  const [second] = backups().filter(name => !first.includes(name))
  assert.equal(readFileSync(join(dirname(path), second), 'utf8'), saved)
  doctor(false)
  says(init('--remove').text, '条目不存在', 'Entry absent')
  assert.equal(readFileSync(path, 'utf8'), removed)
  assert.equal(listing().length, first.length + 2)

  for (const text of outputs) {
    assert.ok(!text.includes(secret), 'private value in output')
    if (variant.locale === 'en') assert.doesNotMatch(text.replaceAll('工具', '').replaceAll('测试', ''), han)
  }
}

function manualRefusal(id: McpClient, locale: Locale) {
  if (id === 'command-code') return locale === 'zh' ? /仅提供只读指引/ : /setup is read-only/
  return locale === 'zh' ? /仅支持手工配置/ : /Manual setup only/
}

/** Preview-only clients: file actions are refused before any access, and the snippet works when pasted. */
function manual(root: string, id: McpClient, index: number, variant: Variant) {
  const { env, cwd, at } = place(root)
  Object.assign(process.env, env)
  process.chdir(cwd)
  const files = locations[id].files
  const file = files[index % files.length] as string | undefined
  const path = file ? at(file) : join(cwd, 'settings.json')
  mkdirSync(dirname(path), { recursive: true })
  const content = `keep ${secret}\n`
  writeFileSync(path, content)
  for (const action of [[], ['--dry-run'], ['--write'], ['--remove']]) {
    assert.throws(() => planClientInit(['--client', id, '--config', path, ...action], defaults(variant)), (error: Error) => {
      assert.match(error.message, manualRefusal(id, variant.locale))
      assert.ok(error.message.includes('init --client ' + id) && !error.message.includes(secret))
      return true
    })
  }
  for (const action of ['--write', '--remove']) {
    assert.throws(() => planClientInit(['--client', id, action], defaults(variant)),
      id === 'command-code' ? manualRefusal(id, variant.locale) : /--config/)
  }
  assert.equal(readFileSync(path, 'utf8'), content)
  assert.deepEqual(readdirSync(dirname(path)), [basename(path)])

  const preview = planClientInit(['--client', id], defaults(variant))
  assert.ok(typeof preview === 'string')
  const { runtime, entryPath, dshHome } = defaults(variant)
  if (id === 'command-code') {
    const cli = variant.paths === 'win32' ? 'cmdc' : 'cmd'
    assert.equal(snippet(preview), `${cli} mcp add --env 'DSH_HOME=${dshHome}' dsh-bridge ${variant.paths === 'win32' ? "'--'" : '--'} '${runtime.command}' '${entryPath}'`)
    assert.ok(preview.includes(cli + ' mcp remove dsh-bridge'))
    assert.ok(preview.includes(cli + ' mcp list'))
    assert.equal(han.test(preview.replaceAll('工具', '').replaceAll('测试', '')), variant.locale === 'zh')
    return checkReport(clientReport(variant.locale), undefined, false)
  }
  for (const value of [runtime.command, entryPath, dshHome]) {
    assert.ok(snippet(preview).includes(JSON.stringify(value)), `${id}: ${value}`)
  }
  if (variant.locale === 'en') assert.doesNotMatch(preview.replaceAll('工具', '').replaceAll('测试', ''), han)
  // Goose is YAML and Mistral Vibe is TOML. Every other snippet is a complete JSON document.
  let pasted = snippet(preview)
  if (id !== 'goose' && id !== 'mistral-vibe') {
    const json: unknown = JSON.parse(pasted)
    if (id === 'droid') pasted = JSON.stringify({ mcpServers: json }) // documented as "inside mcpServers"
  }
  if (!file) return checkReport(clientReport(variant.locale), undefined, false)
  writeFileSync(path, pasted)
  checkReport(clientReport(variant.locale), file, true)
}

function runVariant(base: string, variant: Variant) {
  const index = variants.findIndex(v => title(v) === title(variant))
  const failures: string[] = []
  // One broken client must not hide the others.
  for (const [ids, check] of [[FILE_CLIENTS, lifecycle], [manualClients, manual]] as const) {
    for (const id of ids) {
      const root = join(base, id)
      try { check(root, id, index, variant) } catch (error) { failures.push(`${id}: ${reason(error)}`) }
      process.chdir(base)
    }
  }
  return { checked: FILE_CLIENTS.length + manualClients.length, failures }
}

// ---- Child processes. Early exits and timeouts always carry the exit code and output. ----

type Result = { status: number | null; stdout: string; stderr: string }
const running = new Set<ChildProcess>()
function collect(label: string, child: ChildProcess, timeoutMs: number): Promise<Result> {
  running.add(child)
  let stdout = '', stderr = ''
  child.stdout!.setEncoding('utf8').on('data', (text: string) => { stdout += text })
  child.stderr!.setEncoding('utf8').on('data', (text: string) => { stderr += text })
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs)
    const settle = (error?: Error) => {
      clearTimeout(timer)
      running.delete(child)
      const { exitCode: status, signalCode } = child
      if (error || signalCode) {
        reject(Error(`${label}: ${error?.message ?? `killed by ${signalCode} (limit ${timeoutMs} ms)`}\nstdout ${stdout || '-'}\nstderr ${stderr || '-'}`))
      } else resolve({ status, stdout, stderr })
    }
    child.once('close', () => settle())
    child.once('error', settle)
  })
}
async function limited<T>(items: readonly T[], run: (item: T) => Promise<void>) {
  const queue = [...items]
  const settled = await Promise.allSettled(Array.from({ length: Math.min(width, queue.length) }, async () => {
    for (let item = queue.shift(); item !== undefined; item = queue.shift()) await run(item)
  }))
  const failed = settled.flatMap(result => result.status === 'rejected' ? [reason(result.reason)] : [])
  assert.deepEqual(failed, [], failed.join('\n\n'))
}
async function isolated(run: (base: string) => Promise<void>) {
  // The writer refuses links on the way to a file, so start from the real temp directory.
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'hb122c-')))
  try { await run(base) } finally {
    for (const child of running) child.kill('SIGKILL')
    rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
}

async function variantInChild(base: string, variant: Variant) {
  const child = fork(self, ['--hb-lifecycle-122', base, JSON.stringify(variant)], {
    cwd: base, execArgv: ['--disable-warning=ExperimentalWarning'], silent: true,
    env: { ...(windows ? { SystemRoot: process.env.SystemRoot } : {}), HOME: base, USERPROFILE: base },
  })
  let reply: ReturnType<typeof runVariant> | undefined
  child.on('message', message => { reply = message as typeof reply })
  const { status, stdout, stderr } = await collect(title(variant), child, 25_000)
  assert.deepEqual({ status, stderr }, { status: 0, stderr: '' }, stdout)
  assert.ok(reply, 'child sent no result')
  assert.equal(reply.checked, catalog.length)
  assert.deepEqual(reply.failures, [], reply.failures.join('\n\n'))
}

// ---- Packaged CLI and doctor ----

let kit = ''
async function buildKit() {
  kit = realpathSync(mkdtempSync(join(tmpdir(), 'hb122p-')))
  const { buildConnector } = await import(/* @vite-ignore */ new URL('../scripts/build-connector.mjs', import.meta.url).href)
  const built = await buildConnector({ version: '0.5.6', release: true, out: kit })
  assert.deepEqual([built.findings.errors, built.findings.warnings, built.missing, built.entries.length], [[], [], [], 4])
}

/** `readOnly` starts Node without any file write permission, so a refusal cannot have written first. */
function packaged(script: 'dsh-bridge.mjs' | 'doctor.mjs', { cwd, env }: Place, args: readonly string[], readOnly = true) {
  const child = spawn(process.execPath, [
    ...(readOnly ? ['--permission', '--allow-fs-read=*'] : []), join(kit, script), ...args,
  ], { cwd, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
  return collect(`${script} ${args.join(' ')}`, child, 10_000)
}
const succeeded = (result: Result) => {
  assert.deepEqual([result.status, result.stderr], [0, ''], result.stdout)
  assert.ok(!result.stdout.includes(secret), 'private value in output')
  return result.stdout
}

async function packagedLifecycle(base: string) {
  // One client per writer: plain JSON, nested JSON, YAML, TOML table and TOML array of tables.
  await limited(['claude-code', 'opencode', 'hermes', 'codex', 'zeroclaw'] as McpClient[], async id => {
    const box = place(join(base, id))
    const file = locations[id].files[0], path = box.at(file)
    mkdirSync(dirname(path), { recursive: true })
    const options = ['init', '--client', id, ...(id === 'claude-code' ? ['--project'] : []), '--lang', 'en']
    const init = async (action: string) => succeeded(await packaged('dsh-bridge.mjs', box, [...options, '--config', path, action], action === '--dry-run'))
    const doctor = async (configured: boolean) => {
      const text = succeeded(await packaged('doctor.mjs', box, ['--clients', '--json', '--lang', 'en']))
      assert.ok(!text.includes(JSON.stringify(base).slice(1, -1)), 'expanded path in doctor output')
      checkReport(JSON.parse(text), file, configured)
    }
    const original = existing(id, succeeded(await packaged('dsh-bridge.mjs', box, options)).replaceAll('\r\n', '\n'))
    writeFileSync(path, original)
    assert.match(await init('--dry-run'), /Would add/)
    assert.equal(readFileSync(path, 'utf8'), original)
    assert.match(await init('--write'), /^Added/)
    const saved = readFileSync(path)
    // The real entry configures itself: this Node and this packaged file.
    for (const value of [process.execPath, join(kit, 'dsh-bridge.mjs')]) assert.ok(saved.includes(JSON.stringify(value)))
    assert.match(await init('--write'), /^Already configured/)
    assert.deepEqual(readFileSync(path), saved)
    await doctor(true)
    assert.match(await init('--remove'), /^Removed/)
    assert.equal(readFileSync(path, 'utf8'), original)
    await doctor(false)
    assert.equal(readdirSync(dirname(path)).filter(name => name.endsWith('.bak')).length, 2)
  })
}

async function packagedRefusals(base: string) {
  const box = place(base)
  const path = join(box.cwd, 'settings.json')
  const content = `keep ${secret}\n`
  writeFileSync(path, content)
  const refused = async (args: readonly string[], locale: Locale) => {
    const { status, stdout, stderr } = await packaged('dsh-bridge.mjs', box, ['init', ...args, '--lang', locale])
    assert.deepEqual([status, stdout], [2, ''], `${args.join(' ')}\n${stderr}`)
    assert.ok(!stderr.includes(secret))
    assert.equal(han.test(stderr), locale === 'zh', stderr)
    return stderr
  }
  const jobs: (() => Promise<void>)[] = manualClients.map((id, i) => async () => {
    // Alternate the language. Both texts are checked for every client in the variants above.
    const locale = i % 2 ? 'en' : 'zh'
    assert.match(await refused(['--client', id, '--config', path, '--write'], locale),
      manualRefusal(id, locale))
  })
  for (const id of ['aider', 'plandex', 'gptel']) {
    for (const locale of ['zh', 'en'] as const) {
      jobs.push(async () => {
        const guide = await refused(['--client', id], locale)
        assert.ok(guide.includes(id) && guide.includes('dsh-bridge init --list') && guide.includes(String(catalog.length)), guide)
        assert.match(guide, locale === 'zh' ? /Smart Flash 本地回环网关/ : /Smart Flash local loopback gateway/)
        // gptel can use MCP through mcp.el. The other two cannot start an MCP server at all.
        if (id === 'gptel') assert.match(guide, /mcp\.el.*init --client generic/)
        else assert.match(guide, locale === 'zh' ? /无法原生接入 MCP stdio.*社区 MCP 桥接/ : /does not natively support MCP stdio.*community MCP bridge/)
        // Asking for a write must not turn the guide into a file operation.
        assert.equal(await refused(['--client', id, '--config', path, '--write'], locale), guide)
      })
    }
  }
  await limited(jobs, job => job())
  assert.equal(readFileSync(path, 'utf8'), content)
  assert.deepEqual(readdirSync(box.cwd), ['settings.json'])
  assert.ok(!existsSync(box.env.DSH_HOME!))
}

async function register() {
  const vitest = process.env.VITEST ? await import('vitest') : undefined
  const node = vitest ? undefined : await import('node:test')
  const removeKit = () => { if (kit) rmSync(kit, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) }
  if (vitest) {
    vitest.beforeAll(buildKit, 60_000)
    vitest.afterAll(removeKit)
  } else {
    node!.before(buildKit, { timeout: 60_000 })
    node!.after(removeKit)
  }
  const test = (name: string, timeoutMs: number, body: () => Promise<void>) => {
    if (vitest) vitest.it(name, body, timeoutMs)
    else void node!.test(name, { timeout: timeoutMs }, body)
  }

  test('the matrix covers the whole catalog: 43 written by init, 12 preview only', 5_000, async () => {
    assert.equal(catalog.length, 55)
    assert.equal(new Set(FILE_CLIENTS).size, 43)
    assert.deepEqual(manualClients, ['goose', 'droid', 'openhands', 'mistral-vibe', 'pi', 'letta-code', 'command-code', 'zed',
      'cherry-studio', 'nanoclaw', 'picoclaw', 'generic'])
    assert.deepEqual(FILE_CLIENTS.filter(id => !locations[id].files.length).sort(), [...unlocated].sort())
    // Every pair of factor levels occurs in some variant.
    for (const [a, b] of [['locale', 'paths'], ['locale', 'file'], ['paths', 'file']] as const) {
      assert.equal(new Set(variants.map(v => v[a] + v[b])).size, 4)
    }
  })
  test('55 clients × 4 pairwise variants: write, repeat, detect, remove and restore', 40_000, () => isolated(async base => {
    await limited(variants, async variant => {
      const dir = join(base, String(variants.indexOf(variant)))
      mkdirSync(dir)
      await variantInChild(dir, variant)
    })
  }))
  test('packaged CLI and doctor: the same lifecycle once per file format', 40_000, () => isolated(packagedLifecycle))
  test('packaged CLI: 12 preview-only clients and 3 gateway guides exit 2 with empty stdout', 40_000, () => isolated(packagedRefusals))
}

if (process.argv[2] === '--hb-lifecycle-122') {
  const reply = runVariant(process.argv[3], JSON.parse(process.argv[4]) as Variant)
  process.send!(reply, () => process.disconnect())
} else await register()
