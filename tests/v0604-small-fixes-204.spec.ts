// @vitest-environment node
/** v0.6.4: settings a tool keeps where only its own files say, the tool list of a shared report, crashed processes, unused panel translations. */
import { execFileSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, sep } from 'node:path'
import ts from 'typescript'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { McpClient } from '../src/client-catalog.ts'
import { planClientInit } from '../src/client-config-gen.ts'
import { maxBytes } from '../src/client-config-moves.ts'
import { createClientConfigController } from '../src/client-config-panel.ts'
import { classifyDetectedClient } from '../src/client-detect.ts'
import { clientLocations } from '../src/client-locations.ts'
import { clientReport, scanInstalledClients } from '../src/doctor-clients.ts'
import { detectedClients } from '../src/doctor-report.ts'
import { defaultProbes } from '../src/health-report.ts'

const proc = vi.hoisted(() => ({ stat: undefined as string | undefined }))
vi.mock('node:fs', async original => {
  const real = await original<typeof import('node:fs')>()
  return { ...real, readFileSync: ((path: string, ...rest: []) => {
    if (typeof path !== 'string' || !path.startsWith('/proc/')) return real.readFileSync(path, ...rest)
    if (proc.stat === undefined) throw Object.assign(Error('ENOENT'), { code: 'ENOENT' })
    return `4242 ${proc.stat} 1 4242 4242 0 -1 4194560`
  }) as typeof real.readFileSync }
})

const WIN = process.platform === 'win32', SECRET = 'SYNTHETIC_KEY_204'
let root: string, home: string, connector: string, saved: NodeJS.ProcessEnv

beforeEach(() => {
  saved = { ...process.env }
  root = mkdtempSync(join(realpathSync(tmpdir()), 'hb204-'))
  home = join(root, 'home')
  connector = join(home, '.dsh', 'connector', 'current', 'dsh-bridge.mjs')
  // Only what a child needs to start. Nothing of this computer can move a tool's settings.
  for (const name of Object.keys(process.env)) if (!/^(?:PATH|PATHEXT|SYSTEMROOT|TEMP|TMP|TMPDIR|VITEST.*|NODE_ENV)$/i.test(name)) delete process.env[name]
  Object.assign(process.env, { HOME: home, USERPROFILE: home, APPDATA: join(home, 'AppData', 'Roaming'), LOCALAPPDATA: join(home, 'AppData', 'Local') })
  put(connector, '// synthetic\n')
})
afterEach(() => {
  vi.restoreAllMocks()
  for (const name of Object.keys(process.env)) if (!(name in saved)) delete process.env[name]
  Object.assign(process.env, saved)
  rmSync(root, { recursive: true, force: true, maxRetries: 5 })
})

function put(path: string, text = '{}\n') {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, text)
  return path
}
/** What `init` writes for this tool. */
function entryFor(client: McpClient, entry = connector) {
  const plan = planClientInit(['--client', client], {
    runtime: { command: WIN ? 'C:\\node\\node.exe' : '/n/node', runAsNode: false }, entryPath: entry, dshHome: join(home, '.dsh'), customHome: false, windows: WIN,
  })
  return (typeof plan === 'string' ? plan : plan.preview).split('\n\n', 1)[0]!
}
const controller = () => createClientConfigController({ markKey: Buffer.alloc(32, 7),
  resolveRuntime: () => ({ connectorCliPath: connector, connectorNodePath: WIN ? 'C:\\node\\node.exe' : '/n/node', dshHome: join(home, '.dsh'), customHome: false }),
})
const preview = (client: McpClient, { handle } = controller()) => handle('s1', { kind: 'client-config', op: 'preview', client })
const state = async (client: McpClient) => (await scanInstalledClients({ connector })).find(c => c.id === client)?.state
/** What doctor and `init --detect` say. */
function looked(client: McpClient) {
  const [row] = clientReport('en', [client]).clients, where = clientLocations(WIN, (_, en) => en, { darwin: process.platform === 'darwin', env: process.env })
  return { status: classifyDetectedClient(row!, where[client])?.status, advice: row!.advice.join('\n') }
}

const unixData = () => process.platform === 'darwin' ? join(home, 'Library', 'Application Support') : join(home, '.config')
/** Claude Desktop's ordinary settings, and the sign that it has run in third-party mode. */
const claude = () => WIN
  ? { file: join(process.env.APPDATA!, 'Claude', 'claude_desktop_config.json'), sign: join(process.env.LOCALAPPDATA!, 'Claude-3p', 'ant-did') }
  : { file: join(unixData(), 'Claude', 'claude_desktop_config.json'), sign: join(unixData(), 'Claude-3p', 'ant-did') }

describe('a tool that may read other settings than the ones shown', () => {
  it('Oh-My-Pi: a folder set in one of its .env files stops the write and asks for a check, naming the variable and nothing else', async () => {
    const usual = put(join(home, '.omp', 'agent', 'mcp.json'), entryFor('oh-my-pi'))
    expect([preview('oh-my-pi').status, await state('oh-my-pi'), looked('oh-my-pi').status]).toEqual(['already-configured', 'configured', 'configured'])
    for (const [file, name] of [
      ['.omp/agent/.env', 'PI_CODING_AGENT_DIR'], ['.omp/.env', 'OMP_CODING_AGENT_DIR'], ['.env', 'OMP_CONFIG_DIR'], ['.env', 'PI_CONFIG_DIR'],
    ] as const) {
      const env = put(join(home, file), `API=${SECRET}\nexport ${name}="${SECRET}-folder" # ${SECRET}\n`)
      expect(preview('oh-my-pi')).toEqual({ status: 'refused', client: 'oh-my-pi', op: 'preview', code: 'moved', by: `${name} (~/${file})` })
      expect(await state('oh-my-pi')).toBe('check')
      const { status, advice } = looked('oh-my-pi')
      expect(status).toBe('attention')
      expect(advice).toContain(`~/${file} · ${name} is set here`)
      expect(advice).not.toContain(SECRET)
      // The process environment wins over every .env.
      process.env.PI_CODING_AGENT_DIR = dirname(usual)
      expect([preview('oh-my-pi').status, looked('oh-my-pi').status]).toEqual(['already-configured', 'configured'])
      delete process.env.PI_CODING_AGENT_DIR
      writeFileSync(env, `API=${SECRET}\n# ${name}=${SECRET}\n${name}=\n`)
      expect([preview('oh-my-pi').status, await state('oh-my-pi')]).toEqual(['already-configured', 'configured'])
    }
    // The project's own .env counts where a project is looked at.
    put(join(root, 'project', '.env'), 'OMP_CONFIG_DIR=.other\n')
    vi.spyOn(process, 'cwd').mockReturnValue(join(root, 'project'))
    expect([looked('oh-my-pi').status, await state('oh-my-pi')]).toEqual(['attention', 'configured'])
  })

  it('Claude Desktop: once it has run in third-party mode, the same. A folder it never used in that mode changes nothing', async () => {
    const [data, folders] = WIN
      ? [join(process.env.APPDATA!, 'Claude'), ['%LOCALAPPDATA%\\Claude-3p', '%LOCALAPPDATA%\\Packages\\Claude_pzs8sxrjxfjjc\\LocalCache\\Local\\Claude-3p']]
      : [join(unixData(), 'Claude'), [process.platform === 'darwin' ? '~/Library/Application Support/Claude-3p' : '~/.config/Claude-3p']]
    put(join(data, 'claude_desktop_config.json'), entryFor('claude-desktop'))
    for (const by of folders) {
      const folder = by.replace('%LOCALAPPDATA%', () => process.env.LOCALAPPDATA!).replace(/^~/, () => home)
      put(join(folder, 'config.json'))
      expect([preview('claude-desktop').status, await state('claude-desktop'), looked('claude-desktop').status]).toEqual(['already-configured', 'configured', 'configured'])
      put(join(folder, 'ant-did'), SECRET)
      expect(preview('claude-desktop')).toEqual({ status: 'refused', client: 'claude-desktop', op: 'preview', code: 'moved', by })
      expect([await state('claude-desktop'), looked('claude-desktop').status]).toEqual(['check', 'attention'])
      expect(looked('claude-desktop').advice).toContain('third-party mode')
      rmSync(folder, { recursive: true })
    }
  })

  it('is listed even when nothing else of it is here, in the panel and in a shared report alike', async () => {
    put(claude().sign)
    put(join(home, '.env'), `OMP_CONFIG_DIR=${SECRET}\n`)
    const both = [{ id: 'oh-my-pi', state: 'check' }, { id: 'claude-desktop', state: 'check' }]
    expect(await scanInstalledClients({ connector })).toEqual(both)
    expect(clientReport('en', undefined, { detectedOnly: true }).clients.map(c => c.id)).toEqual(both.map(c => c.id))
    const text = doctor('--report', '--json'), { clients } = JSON.parse(text) as { clients: { detected: object[]; listed: { id: string; reasons: string[] }[] } }
    expect(clients.detected).toEqual(both)
    expect(clients.listed.filter(c => c.reasons.includes('moved_location')).map(c => c.id)).toEqual(both.map(c => c.id))
    expect(text).not.toContain(SECRET)
  })

  it.each(['claude-desktop', 'oh-my-pi'] as const)('%s: a write from before can still be found and undone, unless the file has changed since', client => {
    const file = put(client === 'oh-my-pi' ? join(home, '.omp', 'agent', 'mcp.json') : claude().file, '{ "mine": 1 }\n'), panel = controller()
    const shown = preview(client, panel)
    const written = panel.handle('s1', { kind: 'client-config', op: 'write', client, token: shown.status === 'preview' ? shown.token : '' })
    if (written.status !== 'written') throw Error(JSON.stringify(written))
    if (client === 'oh-my-pi') put(join(home, '.omp', '.env'), 'PI_CONFIG_DIR=.other\n')
    else put(claude().sign)
    // The panel asks again after the owner has looked at another tool.
    expect(preview(client, panel)).toEqual(written)
    expect(panel.handle('another', { kind: 'client-config', op: 'preview', client })).toMatchObject({ status: 'refused', code: 'moved' })
    const ours = readFileSync(file, 'utf8')
    writeFileSync(file, ours + '\n')
    expect(preview(client, panel)).toMatchObject({ status: 'refused', code: 'moved' })
    writeFileSync(file, ours)
    chmodSync(file, 0o444)
    expect(preview(client, panel)).toMatchObject({ status: 'refused', code: 'moved' })
    chmodSync(file, 0o644)
    expect(panel.handle('s1', { kind: 'client-config', op: 'undo', client, token: written.undoToken })).toMatchObject({ status: 'undone' })
    expect(readFileSync(file, 'utf8')).toBe('{ "mine": 1 }\n')
    expect(preview(client, panel)).toMatchObject({ status: 'refused', code: 'moved' })
  })

  it('Oh-My-Pi: of two files written before, only the later one is offered back', () => {
    const panel = controller(), client = 'oh-my-pi'
    const write = (file: string) => {
      put(file, '{}\n')
      const shown = preview(client, panel)
      const done = panel.handle('s1', { kind: 'client-config', op: 'write', client, token: shown.status === 'preview' ? shown.token : '' })
      expect(done).toMatchObject({ status: 'written', path: file })
      return done
    }
    write(join(home, '.omp', 'agent', 'mcp.json'))
    const later = join(home, 'elsewhere', 'mcp.json')
    process.env.PI_CODING_AGENT_DIR = dirname(later)
    const done = write(later)
    delete process.env.PI_CODING_AGENT_DIR
    put(join(home, '.omp', '.env'), 'PI_CONFIG_DIR=.other\n')
    expect(preview(client, panel)).toEqual(done)
    writeFileSync(later, '{}\n')
    expect(preview(client, panel)).toMatchObject({ status: 'refused', code: 'moved' })
  })

  it('Oh-My-Pi: a .env too large to read leaves the place unsure, but does not make the client appear', async () => {
    const big = put(join(home, '.env'), ''.padEnd(maxBytes + 1, '#'))
    expect(await scanInstalledClients({ connector })).toEqual([])
    rmSync(big)
    put(join(home, '.omp', 'agent', 'mcp.json'), entryFor('oh-my-pi'))
    const text = `API=${SECRET}\n`, env = put(join(home, '.env'), text.padEnd(maxBytes, '#'))
    expect([preview('oh-my-pi').status, await state('oh-my-pi')]).toEqual(['already-configured', 'configured'])
    writeFileSync(env, text.padEnd(maxBytes + 1, '#'))
    expect(preview('oh-my-pi')).toMatchObject({ status: 'refused', code: 'moved', by: '~/.env (> 1 MiB)' })
    expect([await state('oh-my-pi'), looked('oh-my-pi').status]).toEqual(['check', 'attention'])
    expect(looked('oh-my-pi').advice).toContain('~/.env · This file is over 1 MiB and was not read.')
  })
})

function doctor(...args: string[]) {
  return execFileSync(process.execPath, [join(import.meta.dirname, '..', 'scripts', 'doctor.mjs'), ...args], { cwd: root, encoding: 'utf8', windowsHide: true, timeout: 20_000 })
}

it('doctor --report lists the tools found here with the state the panel shows, and no path', () => {
  put(join(home, '.cursor', 'mcp.json'), entryFor('cursor'))
  put(join(home, '.codex', 'config.toml'), entryFor('codex', join(root, 'old', 'dsh-bridge.mjs')))
  put(join(home, '.qwen', 'settings.json'), '{ broken')
  mkdirSync(join(home, '.kiro'))
  const { clients } = JSON.parse(doctor('--report', '--json')) as { clients: { detected: { id: string; state: string }[] } }
  expect(clients.detected).toEqual([
    { id: 'codex', state: 'outdated' }, { id: 'qwen-code', state: 'check' }, { id: 'cursor', state: 'configured' }, { id: 'kiro', state: 'installed' }])
  const found = JSON.parse(doctor('--clients', '--detected', '--json')) as { clients: { id: string }[] }
  expect(found.clients.map(c => c.id)).toEqual(clients.detected.map(c => c.id))
  expect(doctor('--report', '--lang', 'zh')).toMatch(/^本机检测到的客户端.*：Codex CLI 要更新 · Qwen Code 需检查 · Cursor 已配置 · Kiro 已装未配置$/m)
  expect(doctor('--report', '--lang', 'en', '--client', 'cursor,zed')).toMatch(/^Clients found on this computer .*: Cursor set up$/m)
})

it('without an installed connector, no entry is called outdated', async () => {
  rmSync(connector)
  put(join(home, '.cursor', 'mcp.json'), entryFor('cursor', put(join(root, 'kit', 'dsh-bridge.mjs'), '// synthetic\n')))
  expect(await detectedClients(join(home, '.dsh'))).toEqual([{ id: 'cursor', state: 'check' }])
})

it('Linux: a crashed process its parent has not collected is not running', () => {
  vi.spyOn(process, 'kill').mockReturnValue(true)
  const alive = (platform: NodeJS.Platform, stat?: string) => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue(platform)
    proc.stat = stat
    return defaultProbes.alive(4242)
  }
  for (const [stat, running] of [['(node) S', true], ['(node) Z', false], ['(node) X', false], ['(a) S (b c) Z', false], ['(a) Z (b c) R', true]] as const) {
    expect(alive('linux', stat), stat).toBe(running)
  }
  expect(alive('linux')).toBe(true)
  expect(alive('darwin', '(node) Z')).toBe(true)
})

// The panel's t(zh, en) never looks in the dictionary, so a row only it mentions is a second English that nobody sees or keeps right.
// The command line has a t() of its own. It says nothing about the panel, whose dictionary also holds words of Smart Flash.
it('the panel dictionary holds no sentence that only the panel\'s t(zh, en) says', () => {
  const HAN = /\p{Script=Han}/u, src = join(import.meta.dirname, '..', 'src'), said = new Set<string>(), other = new Set<string>()
  const own = join(src, 'client', 'i18n.ts')
  for (const item of readdirSync(src, { recursive: true, withFileTypes: true })) {
    const path = join(item.parentPath, item.name)
    if (!item.isFile() || !/\.tsx?$/.test(path) || path === own || item.name === 'cli-i18n.ts') continue
    const panel = path.startsWith(dirname(own) + sep)
    const look = (into: Set<string>) => function visit(node: ts.Node): void {
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && /^(?:t|say)$/.test(node.expression.text) && node.arguments.length > 1) {
        if (panel) look(said)(node.arguments[0]!)
        node.arguments.slice(1).forEach(visit)
        return
      }
      if ((ts.isStringLiteralLike(node) || ts.isTemplateHead(node) || ts.isTemplateMiddleOrTemplateTail(node) || ts.isJsxText(node)) && HAN.test(node.text)) into.add(node.text)
      ts.forEachChild(node, visit)
    }
    look(other)(ts.createSourceFile(path, readFileSync(path, 'utf8'), ts.ScriptTarget.Latest, false, path.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS))
  }
  /** Whether the other texts, put together in any way, could give this one. */
  const built = (text: string) => {
    const from = Array<boolean>(text.length).fill(false)
    for (const piece of other) {
      if (piece.includes(text)) return true
      for (let at = text.indexOf(piece); at >= 0; at = text.indexOf(piece, at + 1)) from.fill(true, at, at + piece.length)
      for (let n = Math.min(piece.length, text.length) - 1; n > 0; n--) {
        if (text.startsWith(piece.slice(-n))) from.fill(true, 0, n)
        if (text.endsWith(piece.slice(0, n))) from.fill(true, text.length - n)
      }
    }
    return from.every((yes, i) => yes || !HAN.test(text[i]!))
  }
  const keys = Array.from(readFileSync(own, 'utf8').matchAll(/^  \[("(?:[^"\\]|\\.)*"), /gm), m => JSON.parse(m[1]!) as string)
  // Only to notice when the pattern above no longer fits the file.
  expect(keys.length).toBeGreaterThan(100)
  expect(keys.filter(key => said.has(key) && !built(key)), 'delete these rows from src/client/i18n.ts').toEqual([])
})
