// @vitest-environment node
/** WORK-168 · v0.5.48 regression tests for items 1–7 (locations, amp jsonc, XDG, double BOM, dedup, readonly backup, damaged-record disable). */
import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { McpClient } from '../src/client-catalog.ts'
import { applyClientFile, saveClientConfigFile } from '../src/client-config-file.ts'
import { planClientInit, type ClientFilePlan, type InitDefaults } from '../src/client-config-gen.ts'
import { settingsFiles } from '../src/client-config-moves.ts'
import { createClientConfigController } from '../src/client-config-panel.ts'
import { buildClientDetectReport } from '../src/client-detect.ts'
import { clientLocations } from '../src/client-locations.ts'
import { USER_WRITABLE_CLIENTS, type ClientConfigOp, type ClientConfigResult } from '../src/client-write-support.ts'
import { parseAction, parseView } from '../src/client/remote.ts'
import { createDesktopHost, type DesktopPort } from '../src/desktop.ts'
import { LIVE_JOBS_SQLITE } from '../src/device-maintenance.ts'
import { clientReport, scanInstalledClients } from '../src/doctor-clients.ts'
import { devicePipe, deviceRecordPath, saveDevice } from '../src/remembered-device.ts'
import { connectLocal } from '../src/local-link.ts'
import { JobStore } from '../src/store.ts'
import { createSubscriptionClient, parseSubscriptionArgs } from '../src/subscription-cli.ts'

const WIN = process.platform === 'win32'
const DARWIN = process.platform === 'darwin'
const samePath = (a: string, b: string) => {
  const na = resolve(a), nb = resolve(b)
  return WIN ? na.toLowerCase() === nb.toLowerCase() : na === nb
}

// Clear every location variable so host env never leaks into a test.
const MOVE_SOURCES = [
  readFileSync(join(import.meta.dirname, '..', 'src', 'client-locations.ts'), 'utf8'),
  readFileSync(join(import.meta.dirname, '..', 'src', 'client-config-moves.ts'), 'utf8'),
].join('\n')
const ENV_VARS = new Set([...MOVE_SOURCES.matchAll(/\$([A-Z][A-Z_]+)/g)].map(m => m[1]!)
  .concat('MIMOCODE_HOME', 'MIMOCODE_CONFIG_DIR', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME', 'DSH_HOME', 'HB_LANG'))

let root: string, home: string, roaming: string, local: string, workdir: string
let savedEnv: NodeJS.ProcessEnv
let runtime: { connectorCliPath: string; connectorNodePath: string; dshHome: string; customHome: boolean }
const cleanups: (() => void | Promise<void>)[] = []

beforeEach(() => {
  savedEnv = { ...process.env }
  root = mkdtempSync(join(realpathSync(tmpdir()), 'hb168-'))
  home = join(root, 'home')
  roaming = join(home, 'AppData', 'Roaming')
  local = join(home, 'AppData', 'Local')
  workdir = join(root, 'proj')
  for (const name of Object.keys(process.env)) if (ENV_VARS.has(name.toUpperCase())) delete process.env[name]
  Object.assign(process.env, { HOME: home, USERPROFILE: home, APPDATA: roaming, LOCALAPPDATA: local })
  for (const dir of [home, roaming, local, workdir]) mkdirSync(dir, { recursive: true })
  vi.spyOn(process, 'cwd').mockReturnValue(workdir)
  runtime = {
    connectorCliPath: join(root, 'kit', 'dsh-bridge.mjs'),
    connectorNodePath: join(root, 'kit', WIN ? 'node.exe' : 'node'),
    dshHome: join(root, 'dsh'),
    customHome: true,
  }
})

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!()
  vi.restoreAllMocks()
  for (const name of Object.keys(process.env)) if (!(name in savedEnv)) delete process.env[name]
  Object.assign(process.env, savedEnv)
  rmSync(root, { recursive: true, force: true, maxRetries: 5 })
})

function put(path: string, text = '{}\n') {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, text)
  return path
}

function panel() {
  const { handle } = createClientConfigController({ markKey: Buffer.alloc(32, 9), resolveRuntime: () => runtime })
  const run = (op: ClientConfigOp, client: McpClient, token?: string) =>
    handle('s1', { kind: 'client-config', op, client, ...(token ? { token } : {}) })
  return { run }
}

function expandToken(token: string, env: Record<string, string | undefined>): string | undefined {
  const [r, ...rest] = token.split(/[\\/]/)
  const base = r === '~' ? home
    : r === '$CODEX_HOME' ? env.CODEX_HOME?.trim() || join(home, '.codex')
    : r === '%APPDATA%' ? env.APPDATA?.trim() || roaming
    : r === '%LOCALAPPDATA%' ? env.LOCALAPPDATA?.trim() || local
    : r!.startsWith('$') ? env[r!.slice(1)]?.trim() || undefined : undefined
  return base && join(base, ...rest)
}

function initPlan(client: McpClient, file: string, mode: '--write' | '--remove' = '--write', lang = 'zh'): ClientFilePlan {
  const defaults: InitDefaults = {
    runtime: { command: runtime.connectorNodePath, runAsNode: false },
    entryPath: runtime.connectorCliPath,
    dshHome: runtime.dshHome,
    customHome: true,
    windows: WIN,
    locationOptions: { darwin: DARWIN, env: process.env },
  }
  const plan = planClientInit(['--client', client, '--config', file, mode, '--lang', lang], defaults)
  assert.ok(typeof plan !== 'string')
  return plan
}

describe('1. 面板配置位置与写入位置出自同一份数据（逐款比对）', () => {
  it('全部 39 款可写工具：clientLocations 展开后的用户级文件覆盖 settingsFiles 返回的写入目标', () => {
    const locations = clientLocations(WIN, zh => zh, { darwin: DARWIN, env: process.env })
    for (const client of USER_WRITABLE_CLIENTS) {
      const shownPaths = locations[client].files.flatMap(token => expandToken(token, process.env) ?? [])
      const writeTargets = settingsFiles(client).files.map(file => file.path)
      expect(writeTargets.length, client).toBeGreaterThan(0)
      for (const target of writeTargets) {
        expect(shownPaths.some(shown => samePath(shown, target)), `${client}: ${target} not in [${shownPaths.join(', ')}]`).toBe(true)
      }
    }
  })

  it('Void、Windows 新版 Claude Desktop、ForgeCode 与 Linux 设了 XDG_CONFIG_HOME 的 nanocoder 两边一致', () => {
    // Void: preferred ~/.void-editor/mcp.json appears in both clientLocations and settingsFiles
    for (const win of [true, false]) {
      const voidLoc = clientLocations(win, zh => zh).void
      expect(voidLoc.files[0]).toBe('~/.void-editor/mcp.json')
      expect(voidLoc.label).toContain('~/.void-editor/mcp.json')
    }
    mkdirSync(join(home, '.void-editor'), { recursive: true })
    expect(samePath(settingsFiles('void').files[0]!.path, join(home, '.void-editor', 'mcp.json'))).toBe(true)

    // Windows new Claude Desktop: both Claude-Data and Packages appear in Windows clientLocations (and not on macOS)
    const winClaude = clientLocations(true, zh => zh)['claude-desktop']
    expect(winClaude.files).toEqual([
      '%LOCALAPPDATA%\\Claude-Data\\claude_pzs8sxrjxfjjc\\claude_desktop_config.json',
      '%LOCALAPPDATA%\\Packages\\Claude_pzs8sxrjxfjjc\\LocalCache\\Roaming\\Claude\\claude_desktop_config.json',
      '%APPDATA%\\Claude\\claude_desktop_config.json',
    ])
    const linux = '~/.config/Claude/claude_desktop_config.json', mac = '~/Library/Application Support/Claude/claude_desktop_config.json'
    for (const [darwin, files] of [[false, [linux]], [true, [mac]], [undefined, [linux, mac]]] as const) {
      expect(clientLocations(false, zh => zh, { darwin })['claude-desktop'].files).toEqual(files)
    }
    if (WIN) {
      const cdDir = join(local, 'Claude-Data', 'claude_pzs8sxrjxfjjc')
      mkdirSync(cdDir, { recursive: true })
      expect(samePath(settingsFiles('claude-desktop').files[0]!.path, join(cdDir, 'claude_desktop_config.json'))).toBe(true)
    }

    // Linux nanocoder with XDG_CONFIG_HOME set
    const linuxNano = clientLocations(false, zh => zh, { darwin: false, env: { XDG_CONFIG_HOME: '/custom/xdg' } }).nanocoder
    expect(linuxNano.files).toEqual(['$XDG_CONFIG_HOME/nanocoder/.mcp.json', '.mcp.json'])
    // macOS and Windows nanocoder ignore XDG_CONFIG_HOME
    expect(clientLocations(false, zh => zh, { darwin: true, env: { XDG_CONFIG_HOME: '/custom/xdg' } }).nanocoder.files)
      .toEqual(['~/Library/Preferences/nanocoder/.mcp.json', '.mcp.json'])
    expect(clientLocations(true, zh => zh, { env: { XDG_CONFIG_HOME: 'C:\\custom\\xdg' } }).nanocoder.files)
      .toEqual(['%APPDATA%\\nanocoder\\.mcp.json', '.mcp.json'])

    // ForgeCode preferred ~/forge/.mcp.json
    expect(clientLocations(WIN, zh => zh).forgecode.files).toContain('~/forge/.mcp.json')
    mkdirSync(join(home, 'forge'), { recursive: true })
    expect(samePath(settingsFiles('forgecode').files[0]!.path, join(home, 'forge', '.mcp.json'))).toBe(true)
  })

  it('环境变量移动位置时，逐款比对 clientLocations 与 settingsFiles 指向同一目标', () => {
    const moved = join(root, 'moved')
    const envCases: [McpClient, string, string][] = [
      ['codex', 'CODEX_HOME', join(moved, 'config.toml')],
      ['gemini-cli', 'GEMINI_CLI_HOME', join(moved, '.gemini', 'settings.json')],
      ['qwen-code', 'QWEN_HOME', join(moved, 'settings.json')],
      ['opencode', 'OPENCODE_CONFIG_DIR', join(moved, 'opencode.json')],
      ['opencode', 'XDG_CONFIG_HOME', join(moved, 'opencode', 'opencode.json')],
      ['crush', 'CRUSH_GLOBAL_CONFIG', join(moved, 'crush.json')],
      ['crush', 'XDG_CONFIG_HOME', join(moved, 'crush', 'crush.json')],
      ['amp', 'AMP_SETTINGS_FILE', join(moved, 'my-amp.json')],
      ['hermes', 'HERMES_HOME', join(moved, 'config.yaml')],
      ['oh-my-pi', 'PI_CODING_AGENT_DIR', join(moved, 'mcp.json')],
      ['kimi-cli', 'KIMI_CODE_HOME', join(moved, 'mcp.json')],
      ['forgecode', 'FORGE_CONFIG', join(moved, '.mcp.json')],
      ['copilot-cli', 'COPILOT_HOME', join(moved, 'mcp-config.json')],
      ['junie-cli', 'JUNIE_HOME', join(moved, 'mcp', 'mcp.json')],
      ['mimo-code', 'MIMOCODE_HOME', join(moved, 'config', 'mimocode.jsonc')],
      ['grok-build', 'GROK_HOME', join(moved, 'config.toml')],
      ['codewhale', 'CODEWHALE_HOME', join(moved, 'mcp.json')],
      ['nanocoder', 'NANOCODER_CONFIG_DIR', join(moved, '.mcp.json')],
      ['qoder', 'QODER_CONFIG_DIR', join(moved, 'settings.json')],
      ['cline', 'CLINE_DATA_DIR', join(moved, 'settings', 'cline_mcp_settings.json')],
      ['kilo-code', 'XDG_CONFIG_HOME', join(moved, 'kilo', 'kilo.jsonc')],
      ['continue', 'CONTINUE_GLOBAL_DIR', join(moved, 'mcpServers', 'dsh-bridge.json')],
      ['openclaw', 'OPENCLAW_STATE_DIR', join(moved, 'openclaw.json')],
      ['zeroclaw', 'ZEROCLAW_CONFIG_DIR', join(moved, 'config.toml')],
    ]
    for (const [client, variable, expected] of envCases) {
      const value = variable === 'AMP_SETTINGS_FILE' ? expected : moved
      process.env[variable] = value
      const shown = clientLocations(WIN, zh => zh, { darwin: DARWIN, env: process.env })[client].files
        .flatMap(token => expandToken(token, process.env) ?? [])
      const target = settingsFiles(client).files[0]!.path
      expect(samePath(target, expected), `${client}/${variable}`).toBe(true)
      expect(shown.some(p => samePath(p, target)), `${client}/${variable}: ${target} not in [${shown.join(', ')}]`).toBe(true)
      delete process.env[variable]
    }
  })
})

describe('2. amp 只有 settings.jsonc 时不另建 settings.json', () => {
  it('仅存在纯 JSON 的 settings.jsonc：写入并撤回该文件，不创建 settings.json', () => {
    const dir = join(home, '.config', 'amp')
    const jsonc = put(join(dir, 'settings.jsonc'), '{ "amp.tools.enabled": true }\n')
    const json = join(dir, 'settings.json')
    const { run } = panel()
    const preview = run('preview', 'amp')
    assert.equal(preview.status, 'preview')
    expect(samePath(preview.path, jsonc)).toBe(true)
    const written = run('write', 'amp', preview.token)
    assert.equal(written.status, 'written')
    expect(samePath(written.path, jsonc)).toBe(true)
    expect(existsSync(json)).toBe(false)
    expect(readFileSync(jsonc, 'utf8')).toContain('dsh-bridge')

    // Undo restores exact original bytes
    const undone = run('undo', 'amp', written.undoToken)
    assert.equal(undone.status, 'undone')
    expect(readFileSync(jsonc, 'utf8')).toBe('{ "amp.tools.enabled": true }\n')
    expect(existsSync(json)).toBe(false)
  })

  it('仅存在含注释的 settings.jsonc：按 jsonc 拒绝并保持原文件不变，不创建 settings.json', () => {
    const dir = join(home, '.config', 'amp')
    const original = '// my amp settings\n{ "amp.tools.enabled": true, }\n'
    const jsonc = put(join(dir, 'settings.jsonc'), original)
    const json = join(dir, 'settings.json')
    expect(panel().run('preview', 'amp')).toMatchObject({ status: 'refused', client: 'amp', code: 'jsonc' })
    expect(existsSync(json)).toBe(false)
    expect(readFileSync(jsonc, 'utf8')).toBe(original)
  })

  it('settings.json 与 settings.jsonc 同时存在：按 multiple-configs 拒绝，两份都不改', () => {
    const dir = join(home, '.config', 'amp')
    const json = put(join(dir, 'settings.json'), '{}\n')
    const jsonc = put(join(dir, 'settings.jsonc'), '{}\n')
    expect(panel().run('preview', 'amp')).toMatchObject({ status: 'refused', client: 'amp', code: 'multiple-configs' })
    expect(readFileSync(json, 'utf8')).toBe('{}\n')
    expect(readFileSync(jsonc, 'utf8')).toBe('{}\n')
  })

  it('doctor --clients 能识别带注释的 settings.jsonc 中的桥接条目', () => {
    const dir = join(home, '.config', 'amp')
    put(join(dir, 'settings.jsonc'), '// comment\n{ "amp.mcpServers": { "dsh-bridge": { "command": "node", "args": ["dsh-bridge.mjs"], }, }, }\n')
    const [row] = clientReport('zh', ['amp']).clients
    expect(row!.status).toBe('config_visible')
    expect(row!.visibleAt).toEqual(['~/.config/amp/settings.jsonc'])
  })
})

describe('3. XDG_CONFIG_HOME 只有空白才当没设，别的取值不写默认位置', () => {
  it.each(['', '   \t '])('XDG_CONFIG_HOME=%j 时退回 ~/.config', badXdg => {
    process.env.XDG_CONFIG_HOME = badXdg
    // Put valid configs in default ~/.config locations
    const openCode = put(join(home, '.config', 'opencode', 'opencode.json'), '{"mcp":{"servers":{"dsh-bridge":{"type":"local","command":["node","dsh-bridge.mjs"]}}}}\n')
    const crush = put(join(home, '.config', 'crush', 'crush.json'), '{"mcp":{"dsh-bridge":{"command":"node","args":["dsh-bridge.mjs"]}}}\n')
    const kilo = put(join(home, '.config', 'kilo', 'kilo.jsonc'), '{"mcp":{"dsh-bridge":{"command":["node","dsh-bridge.mjs"]}}}\n')
    const amp = put(join(home, '.config', 'amp', 'settings.json'), '{}\n')

    // 1) Check side: clientLocations + doctor + detect all fall back to ~/.config
    const locs = clientLocations(WIN, zh => zh, { darwin: false, env: process.env })
    expect(locs.opencode.files).toContain('~/.config/opencode/opencode.json')
    expect(locs.crush.files).toContain('~/.config/crush/crush.json')
    expect(locs['kilo-code'].files).toContain('~/.config/kilo/kilo.jsonc')
    expect(locs['mimo-code'].files).toContain('~/.config/mimocode/mimocode.jsonc')
    expect(clientLocations(false, zh => zh, { darwin: false, env: { XDG_CONFIG_HOME: badXdg } }).nanocoder.files)
      .toEqual(['~/.config/nanocoder/.mcp.json', '.mcp.json'])

    const report = clientReport('zh', ['opencode', 'crush', 'kilo-code'])
    for (const row of report.clients) {
      expect(row.status, `${row.id} with XDG=${JSON.stringify(badXdg)}`).toBe('config_visible')
      expect(row.visibleAt[0]).toMatch(/^~\/\.config\//)
    }

    // 2) Write side: settingsFiles + panel preview all fall back to ~/.config (amp not refused as moved)
    expect(samePath(settingsFiles('opencode').files[0]!.path, openCode)).toBe(true)
    expect(samePath(settingsFiles('crush').files[0]!.path, crush)).toBe(true)
    expect(samePath(settingsFiles('kilo-code').files[0]!.path, kilo)).toBe(true)
    expect(panel().run('preview', 'amp')).toMatchObject({ status: 'preview', path: amp })
  })

  // 这几款直接用变量原值，不会退回 ~/.config，写到那里工具读不到。
  it.each(['relative/xdg', '~/.config', ...(WIN ? ['\\\\filesrv\\home$\\u\\.config', '\\cfg', '/cfg'] : ['//filesrv/cfg'])])('XDG_CONFIG_HOME=%j 时四款都不写默认位置', value => {
    process.env.XDG_CONFIG_HOME = value
    for (const [client, file] of [['opencode', 'opencode/opencode.json'], ['crush', 'crush/crush.json'], ['kilo-code', 'kilo/kilo.jsonc'], ['mimo-code', 'mimocode/mimocode.jsonc']] as const) {
      put(join(home, '.config', ...file.split('/')))
      expect(panel().run('preview', client), client).toMatchObject({ status: 'refused' })
    }
  })
})

it('家目录里有个普通的 forge 文件夹，不算装了 ForgeCode；里面有 .mcp.json 才算', async () => {
  put(join(home, 'forge', 'readme.txt'), 'my minecraft mods')
  expect(await scanInstalledClients()).toEqual([])
  put(join(home, 'forge', '.mcp.json'))
  expect(await scanInstalledClients()).toMatchObject([{ id: 'forgecode' }])
})

describe('4. 文件开头有两个 BOM 时视为读不了并给出下一步', () => {
  it('双 BOM 的 JSONC / JSON / YAML / TOML 在 doctor 中标为 unknown 并给下一步，单 BOM 仍可读', () => {
    const dbl = Buffer.from([0xef, 0xbb, 0xbf, 0xef, 0xbb, 0xbf])
    const sgl = Buffer.from([0xef, 0xbb, 0xbf])
    const opencodeFile = join(workdir, 'opencode.json')
    const zedFile = join(workdir, '.zed', 'settings.json')
    const cursorFile = join(workdir, '.cursor', 'mcp.json')
    const hermesFile = WIN ? join(local, 'hermes', 'config.yaml') : join(home, '.hermes', 'config.yaml')
    const codexFile = join(home, '.codex', 'config.toml')

    const opencodeBody = Buffer.from('{"mcp":{"servers":{"dsh-bridge":{"type":"local","command":["node","dsh-bridge.mjs"]}}}}\n')
    const zedBody = Buffer.from('{"context_servers":{"dsh-bridge":{"command":"node","args":["dsh-bridge.mjs"]}}}\n')
    const cursorBody = Buffer.from('{"mcpServers":{"dsh-bridge":{"command":"node","args":["dsh-bridge.mjs"]}}}\n')
    const hermesBody = Buffer.from('mcp_servers:\n  dsh-bridge:\n    command: "node"\n    args:\n      - "dsh-bridge.mjs"\n    timeout: 620\n')
    const codexBody = Buffer.from('[mcp_servers.dsh-bridge]\ncommand = "node"\nargs = ["dsh-bridge.mjs"]\n')

    for (const [file, body] of [
      [opencodeFile, opencodeBody], [zedFile, zedBody], [cursorFile, cursorBody], [hermesFile, hermesBody], [codexFile, codexBody],
    ] as const) {
      mkdirSync(dirname(file), { recursive: true })
      writeFileSync(file, Buffer.concat([dbl, body]))
    }

    for (const locale of ['zh', 'en'] as const) {
      const report = clientReport(locale, ['opencode', 'zed', 'cursor', 'hermes', 'codex'])
      for (const row of report.clients) {
        expect(row.status, `${row.id}/${locale}`).toBe('unknown')
        expect(row.visibleAt, `${row.id}/${locale}`).toEqual([])
        expect(row.unknownAt.length, `${row.id}/${locale}`).toBe(1)
        expect(row.advice.join(' '), `${row.id}/${locale}`).toMatch(locale === 'zh' ? /手动核对文件格式/ : /Check the file format/i)
      }
      const detected = buildClientDetectReport(report, {
        remembered: false, locale, windows: WIN, explicitPlatform: false,
      }, { home, cwd: workdir, env: process.env, windows: WIN, darwin: DARWIN })
      for (const id of ['opencode', 'zed', 'cursor', 'hermes', 'codex']) {
        const entry = detected.clients.find(c => c.id === id)
        expect(entry?.status, `${id}/${locale}`).toBe('attention')
      }
    }

    // Write path (CLI + panel) also refuses double BOM with next-step guidance
    expect(() => applyClientFile(initPlan('opencode', opencodeFile, '--write', 'zh'))).toThrow(/格式无效.*手工合并/)
    const ampFile = join(home, '.config', 'amp', 'settings.json')
    mkdirSync(dirname(ampFile), { recursive: true })
    writeFileSync(ampFile, Buffer.concat([dbl, Buffer.from('{}\n')]))
    expect(panel().run('preview', 'amp')).toMatchObject({ status: 'refused', code: 'format' })

    // Single BOM remains readable
    writeFileSync(opencodeFile, Buffer.concat([sgl, opencodeBody]))
    writeFileSync(hermesFile, Buffer.concat([sgl, hermesBody]))
    const singleReport = clientReport('zh', ['opencode', 'hermes'])
    expect(singleReport.clients.every(c => c.status === 'config_visible')).toBe(true)
  })
})

describe('5. 在工具的全局配置目录里运行检查时，同一文件只列一次', () => {
  it('在 ~/.config/opencode、~/.forge、nanocoder 全局目录和 ~ 运行 doctor 与 detect 都不重复列出同一文件', () => {
    const cases: { id: McpClient; dir: string; file: string; content: string; expectedToken: string }[] = [
      {
        id: 'opencode',
        dir: join(home, '.config', 'opencode'),
        file: 'opencode.json',
        content: '{"mcp":{"servers":{"dsh-bridge":{"type":"local","command":["node","dsh-bridge.mjs"]}}}}\n',
        expectedToken: '~/.config/opencode/opencode.json',
      },
      {
        id: 'forgecode',
        dir: join(home, '.forge'),
        file: '.mcp.json',
        content: '{"mcpServers":{"dsh-bridge":{"command":"node","args":["dsh-bridge.mjs"]}}}\n',
        expectedToken: '~/.forge/.mcp.json',
      },
      {
        id: 'nanocoder',
        dir: WIN ? join(roaming, 'nanocoder') : DARWIN ? join(home, 'Library', 'Preferences', 'nanocoder') : join(home, '.config', 'nanocoder'),
        file: '.mcp.json',
        content: '{"mcpServers":{"dsh-bridge":{"command":"node","args":["dsh-bridge.mjs"],"toolTimeout":620000}}}\n',
        expectedToken: WIN ? '%APPDATA%\\nanocoder\\.mcp.json' : DARWIN ? '~/Library/Preferences/nanocoder/.mcp.json' : '~/.config/nanocoder/.mcp.json',
      },
      {
        id: 'gemini-cli',
        dir: home,
        file: join('.gemini', 'settings.json'),
        content: '{"mcpServers":{"dsh-bridge":{"command":"node","args":["dsh-bridge.mjs"]}}}\n',
        expectedToken: '~/.gemini/settings.json',
      },
    ]

    for (const c of cases) {
      put(join(c.dir, c.file), c.content)
      vi.mocked(process.cwd).mockReturnValue(c.dir)
      const report = clientReport('zh', [c.id])
      const row = report.clients[0]!
      expect(row.visibleAt, c.id).toEqual([c.expectedToken])
      expect(row.unknownAt, c.id).toEqual([])
      const detected = buildClientDetectReport(report, {
        remembered: false, locale: 'zh', windows: WIN, explicitPlatform: false,
      }, { home, cwd: c.dir, env: process.env, windows: WIN, darwin: DARWIN })
      expect(detected.clients.find(x => x.id === c.id)?.matchedPaths, c.id).toEqual([c.expectedToken])
    }

    // Broken file inside ~/.config/opencode also appears only once in unknownAt and matchedPaths
    const ocDir = join(home, '.config', 'opencode')
    put(join(ocDir, 'opencode.json'), '{broken')
    vi.mocked(process.cwd).mockReturnValue(ocDir)
    const brokenReport = clientReport('zh', ['opencode'])
    expect(brokenReport.clients[0]!.unknownAt).toEqual(['~/.config/opencode/opencode.json'])
    const brokenDetect = buildClientDetectReport(brokenReport, {
      remembered: false, locale: 'zh', windows: WIN, explicitPlatform: false,
    }, { home, cwd: ocDir, env: process.env, windows: WIN, darwin: DARWIN })
    expect(brokenDetect.clients.find(x => x.id === 'opencode')?.matchedPaths).toEqual(['~/.config/opencode/opencode.json'])
  })
})

describe('6. 只读文件 --write 失败时清掉本次备份，不动已有备份', () => {
  it.runIf(WIN)('只读文件重复 --write 失败时不新增 .bak，已有旧备份保持原样', () => {
    const dir = join(root, 'ro')
    const file = put(join(dir, 'mcp.json'), '{ "keep": 1 }\n')
    const earlierBak = put(file + '.dsh-bridge-earlier.bak', 'earlier-backup')
    chmodSync(file, 0o444)
    cleanups.push(() => { try { chmodSync(file, 0o666) } catch { /* ignore */ } })

    const plan = initPlan('cursor', file, '--write', 'zh')
    for (let i = 0; i < 2; i++) {
      expect(() => applyClientFile(plan)).toThrow()
      expect(readdirSync(dir).sort()).toEqual(['mcp.json', 'mcp.json.dsh-bridge-earlier.bak'])
    }
    expect(readFileSync(earlierBak, 'utf8')).toBe('earlier-backup')
    expect(readFileSync(file, 'utf8')).toBe('{ "keep": 1 }\n')
  })

  it('saveClientConfigFile 在建完备份后发现文件变更时清掉本次备份，不动旧备份', () => {
    const dir = join(root, 'changed-save')
    const file = put(join(dir, 'mcp.json'), '{ "v": 1 }\n')
    const earlierBak = put(file + '.dsh-bridge-earlier.bak', 'earlier')
    const staleBefore = Buffer.from('{ "v": 0 }\n')
    expect(() => saveClientConfigFile({ path: file, client: 'cursor' } as ClientFilePlan, staleBefore, '{ "v": 2 }\n'))
      .toThrow(/changed/)
    expect(readdirSync(dir).sort()).toEqual(['mcp.json', 'mcp.json.dsh-bridge-earlier.bak'])
    expect(readFileSync(earlierBak, 'utf8')).toBe('earlier')
  })
})

describe('7. 授权记录刚损坏、连接还在时点「停用桥接」一次成功且撤权真生效', () => {
  const sid = 'main-168'

  async function startLiveHost(dir: string, profiles: readonly (string | undefined)[]) {
    const ctx = new Context()
    const services = ctx as unknown as { provide(name: string, value: unknown): void }
    services.provide('connection', { allowsRemoteAuthorities: false })
    services.provide('typert', { register() {} })
    services.provide('typertGateway', { registerService() {}, register() {} })
    services.provide('sessions', { get: (id: string) => ({ id, header: { title: id } }) })
    services.provide('agents', { get: (id: string) => ({ id }), list: () => [] })
    let runCalls = 0
    const port: DesktopPort = {
      live: true, scope: 'live:', snapshot: async () => undefined, route: async () => ({}),
      workerHost: () => ({
        modeOf: () => 'workspace-write', cwdOf: () => dir, setMode() {},
        async create() { throw Error('Unexpected worker') },
      }),
      agent: {
        inspect: id => ({ available: id === sid, busy: false, provider: 'fixture', model: 'fixture' }),
        async run(_id, text) { runCalls++; return { stopReason: 'end_turn', text: 'reply-' + text } },
      },
    }
    const db = new JobStore(join(dir, LIVE_JOBS_SQLITE))
    const host = createDesktopHost(ctx, port, db, Date.now, dir, { connectorDir: dir })
    const clients = profiles.map(profile => createSubscriptionClient(
      parseSubscriptionArgs(['--remembered', ...(profile === undefined ? [] : ['--profile', profile])]), dir))
    const close = async () => {
      for (const c of clients) c.close()
      try { await host.close(); await ctx.fiber.dispose() } finally { db.close() }
    }
    try { await host.restored } catch (err) { await close(); throw err }
    const control = async (action: unknown) =>
      parseView(JSON.parse(JSON.stringify(await host.control(sid, parseAction(action)))), sid)
    return { host, db, clients, control, close, runCalls: () => runCalls }
  }

  it.each([
    { label: '命名工具授权损坏', profile: 'cursor' as string | undefined },
    { label: 'T3 默认授权损坏', profile: undefined as string | undefined },
  ])('$label、连接仍在线时点「停用桥接」一次成功，旧授权真的连不上也发不了任务', async ({ profile }) => {
    const dir = join(root, 'state-' + (profile ?? 't3'), 'harness-bridge')
    mkdirSync(dir, { recursive: true })
    const t3Grant = saveDevice(dir, sid, true)
    const namedGrant = profile ? saveDevice(dir, sid, true, { profile }) : undefined
    const targetGrant = namedGrant ?? t3Grant
    const targetPath = deviceRecordPath(dir, profile)

    const h = await startLiveHost(dir, [profile])
    cleanups.push(() => h.close())

    // Confirm connection & submit work BEFORE corrupting record
    const beforeConn = await h.clients[0]!.handle({ kind: 'connection' }) as { paired: boolean }
    expect(beforeConn.paired).toBe(true)
    const beforeSubmit = await h.clients[0]!.handle({ kind: 'submit', requestId: 'pre-1', text: 'before' }) as { id: string }
    const beforeWait = await h.clients[0]!.handle({ kind: 'wait', id: beforeSubmit.id, until: 'terminal', timeoutMs: 2500 }) as { job: { state: string } }
    expect(beforeWait.job.state).toBe('completed')
    const callsBefore = h.runCalls()

    // Corrupt record on disk right before clicking Disable Bridge (while live connection is still open)
    writeFileSync(targetPath, '{')

    // Click Disable Bridge ONCE -> must succeed on first try (no DEVICE_CLEANUP_FAILED)
    const disabledView = await h.control({ kind: 'disable' })
    expect(disabledView.enabled).toBe(false)
    expect(existsSync(targetPath)).toBe(false)

    // Proof 1: Existing client handle cannot submit tasks and sees unpaired
    const afterConn = await h.clients[0]!.handle({ kind: 'connection' }) as { paired: boolean }
    expect(afterConn.paired).toBe(false)
    await expect(h.clients[0]!.handle({ kind: 'submit', requestId: 'post-1', text: 'after' })).rejects.toThrow()
    expect(h.runCalls()).toBe(callsBefore)

    // Proof 2: Direct reconnect with the old Device credentials fails (pipe closed -> E_LINK_UNAVAILABLE)
    await expect(connectLocal({ name: devicePipe(targetGrant), onCode: () => {}, deviceKey: targetGrant.key, timeoutMs: 500 }))
      .rejects.toMatchObject({ code: 'E_LINK_UNAVAILABLE' })

    // Proof 3: Restarting host on same state dir does NOT revive the old grant
    await h.close()
    const restarted = await startLiveHost(dir, [profile])
    cleanups.push(() => restarted.close())
    await expect(connectLocal({ name: devicePipe(targetGrant), onCode: () => {}, deviceKey: targetGrant.key, timeoutMs: 500 }))
      .rejects.toMatchObject({ code: 'E_LINK_UNAVAILABLE' })
    const afterRestartConn = await restarted.clients[0]!.handle({ kind: 'connection' }) as { paired: boolean }
    expect(afterRestartConn.paired).toBe(false)
    await expect(restarted.clients[0]!.handle({ kind: 'submit', requestId: 'post-2', text: 'after-restart' })).rejects.toThrow()
    expect(restarted.runCalls()).toBe(0)
  })

  it('真实清理失败（记录变成符号链接/非普通文件）不会吞掉错误，仍报 DEVICE_CLEANUP_FAILED', async () => {
    const dir = join(root, 'state-real-err', 'harness-bridge')
    mkdirSync(dir, { recursive: true })
    saveDevice(dir, sid, true)
    saveDevice(dir, sid, true, { profile: 'cursor' })
    const h = await startLiveHost(dir, ['cursor'])
    cleanups.push(() => h.close())
    expect((await h.clients[0]!.handle({ kind: 'connection' }) as { paired: boolean }).paired).toBe(true)

    // Replace profile record with a directory junction/non-regular entry -> clearDevice must refuse, NOT swallow
    const recordPath = deviceRecordPath(dir, 'cursor')
    rmSync(recordPath)
    const decoy = join(root, 'decoy')
    mkdirSync(decoy, { recursive: true })
    symlinkSync(decoy, recordPath, 'junction')

    await expect(h.control({ kind: 'disable' })).rejects.toThrow('DEVICE_CLEANUP_FAILED')
    // Even though cleanup failed, the old live connection is still closed and cannot submit
    expect((await h.clients[0]!.handle({ kind: 'connection' }) as { paired: boolean }).paired).toBe(false)
    await expect(h.clients[0]!.handle({ kind: 'submit', requestId: 'post-err', text: 'blocked' })).rejects.toThrow()
  })
})
