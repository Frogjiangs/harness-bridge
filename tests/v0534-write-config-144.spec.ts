// @vitest-environment node
/**
 * WORK-144 · v0.5.34: One-click user-level client config write, preview, undo,
 * old-path upgrade replacement (JSON / TOML / YAML), security & isolation.
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import {
  chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync,
  realpathSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it } from 'vitest'
import { CLIENT_CONNECT_CATALOG, type McpClient } from '../src/client-catalog.ts'
import { applyClientFile } from '../src/client-config-file.ts'
import { planClientInit, type InitDefaults } from '../src/client-config-gen.ts'
import { USER_WRITABLE_CLIENTS, isUserWritableClient } from '../src/client-write-support.ts'
import { assertCommand } from '../src/commands.ts'
import { parseAction, parseView, type BridgeView, type ClientConfigResult } from '../src/client/remote.ts'
import { createDesktopHost, type DesktopHostOptions, type DesktopPort } from '../src/desktop.ts'
import { LIVE_JOBS_SQLITE } from '../src/device-maintenance.ts'
import { saveDevice } from '../src/remembered-device.ts'
import { JobStore } from '../src/store.ts'

const SID = 'main-144'
const OTHER_SID = 'other-144'
const COMMAND_ONLY_CLIENTS = CLIENT_CONNECT_CATALOG.map(c => c.id).filter(id => !isUserWritableClient(id))
const REAL_HOME = homedir()
const REAL_LAB = join(process.env.LOCALAPPDATA ?? join(REAL_HOME, 'AppData', 'Local'), 'DSH-Smart-Flash-Lab')
const REAL_CURSOR = join(REAL_HOME, '.cursor', 'mcp.json')
const REAL_CODEX = join(process.env.CODEX_HOME?.trim() || join(REAL_HOME, '.codex'), 'config.toml')

const LOCATION_RULES = readFileSync(join(import.meta.dirname, '..', 'src', 'client-locations.ts'), 'utf8')

const cleanups: (() => void)[] = []

afterEach(() => {
  for (const fn of cleanups.splice(0)) fn()
})

function statSig(path: string): string {
  const st = lstatSync(path, { throwIfNoEntry: false })
  if (!st) return 'absent'
  return `${st.isFile() ? 'f' : st.isDirectory() ? 'd' : 'o'}:${st.size}:${st.mtimeMs}`
}

function captureRealHostBaseline() {
  return {
    lab: statSig(REAL_LAB),
    cursor: statSig(REAL_CURSOR),
    codex: statSig(REAL_CODEX),
  }
}

function assertRealHostUntouched(before: ReturnType<typeof captureRealHostBaseline>) {
  expect(captureRealHostBaseline()).toEqual(before)
}

function makeSandbox() {
  const base = realpathSync(tmpdir())
  const root = mkdtempSync(join(base, 'hb144-'))
  const home = join(root, 'home')
  const appData = join(home, 'AppData', 'Roaming')
  const localAppData = join(home, 'AppData', 'Local')
  const xdg = join(home, '.config')
  const dshHome = join(root, 'dsh-home')
  const deviceDir = join(dshHome, 'state', 'harness-bridge')
  const connectorDir = join(dshHome, 'connector', 'current')
  const connectorCliPath = join(connectorDir, 'dsh-bridge.mjs')
  const nodeBin = process.platform === 'win32' ? 'node.exe' : 'node'
  const connectorNodePath = join(root, 'runtime', nodeBin)
  for (const d of [home, appData, localAppData, xdg, deviceDir, connectorDir, dirname(connectorNodePath)]) {
    mkdirSync(d, { recursive: true })
  }
  writeFileSync(connectorCliPath, '// stub connector\n')
  writeFileSync(connectorNodePath, '')
  const savedEnv = new Map<string, string | undefined>()
  const overrides: Record<string, string | undefined> = {
    HOME: home,
    USERPROFILE: home,
    APPDATA: appData,
    LOCALAPPDATA: localAppData,
    XDG_CONFIG_HOME: xdg,
    DSH_HOME: dshHome,
    CODEX_HOME: undefined,
    HERMES_HOME: undefined,
    KIMI_CODE_HOME: undefined,
    COPILOT_HOME: undefined,
    CONTINUE_GLOBAL_DIR: undefined,
    MIMOCODE_HOME: undefined,
    MIMOCODE_CONFIG_DIR: undefined,
    GROK_HOME: undefined,
    CODEWHALE_MCP_CONFIG: undefined,
    DEEPSEEK_MCP_CONFIG: undefined,
    NANOCODER_CONFIG_DIR: undefined,
    HB_LANG: undefined,
  }
  // Whatever else the location rules read, so no variable set on this computer reaches a test.
  for (const [, name] of LOCATION_RULES.matchAll(/\$([A-Z][A-Z_]+)/g)) if (!(name! in overrides)) overrides[name!] = undefined
  for (const [key, value] of Object.entries(overrides)) {
    savedEnv.set(key, process.env[key])
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  const cleanup = () => {
    for (const [key, value] of savedEnv) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    rmSync(root, { recursive: true, force: true, maxRetries: 5 })
  }
  cleanups.push(cleanup)
  return { root, home, appData, localAppData, xdg, dshHome, deviceDir, connectorCliPath, connectorNodePath }
}

async function startHost(
  sb: ReturnType<typeof makeSandbox>,
  over: {
    live?: boolean
    remote?: boolean
    connectorCliPath?: string | undefined
    connectorNodePath?: string | undefined
    extraSessions?: string[]
  } = {},
) {
  const ctx = new Context()
  const services = ctx as unknown as { provide(name: string, value: unknown): void }
  const ownerPeer = { principal: { kind: 'owner' as const }, signal: new AbortController().signal }
  services.provide('connection', { allowsRemoteAuthorities: over.remote ?? false, browserPeer: ownerPeer })
  services.provide('typert', { register() {} })
  services.provide('typertGateway', { registerService() {}, register() {} })
  const liveSessions = new Set([SID, OTHER_SID, ...(over.extraSessions ?? [])])
  services.provide('sessions', {
    get: (id: string) => liveSessions.has(id) ? { id, header: { title: id } } : undefined,
  })
  services.provide('agents', { get: (id: string) => liveSessions.has(id) ? { id } : undefined, list: () => [] })
  const port: DesktopPort = {
    live: over.live ?? true,
    scope: 'live:',
    snapshot: async () => undefined,
    route: async () => ({}),
    workerHost: () => ({
      modeOf: () => 'workspace-write',
      cwdOf: () => sb.root,
      setMode() {},
      async create() { throw Error('Unexpected worker') },
    }),
    agent: {
      inspect: id => liveSessions.has(id)
        ? { available: true, busy: false, provider: 'smart-flash-live', model: 'flash-1214' }
        : { available: false, busy: false, provider: '', model: '', reason: 'session-not-live' },
      async run() { return { stopReason: 'end_turn', text: 'ok' } },
    },
  }
  const db = new JobStore(join(sb.deviceDir, LIVE_JOBS_SQLITE))
  const opts: DesktopHostOptions = {
    connectorDir: dirname(sb.connectorCliPath),
    connectorCliPath: 'connectorCliPath' in over ? over.connectorCliPath : sb.connectorCliPath,
    connectorNodePath: 'connectorNodePath' in over ? over.connectorNodePath : sb.connectorNodePath,
  }
  const host = createDesktopHost(ctx, port, db, Date.now, sb.deviceDir, opts)
  await host.restored
  const close = async () => {
    try { await host.close(); await ctx.fiber.dispose() } finally { db.close() }
  }
  cleanups.push(() => { void close() })
  const control = async (action: unknown, id = SID, peer = ownerPeer): Promise<BridgeView> =>
    parseView(JSON.parse(JSON.stringify(await host.control(id, parseAction(action), peer as never))), id)
  return { host, db, ownerPeer, control, close }
}

/** Expected user-level config file path for each of the 39 writable clients in our isolated sandbox. */
function expectedUserPath(client: McpClient, sb: ReturnType<typeof makeSandbox>): string {
  const win = process.platform === 'win32'
  const darwin = process.platform === 'darwin'
  const h = sb.home
  const map: Partial<Record<McpClient, string>> = {
    codex: join(h, '.codex', 'config.toml'),
    'gemini-cli': join(h, '.gemini', 'settings.json'),
    'qwen-code': join(h, '.qwen', 'settings.json'),
    opencode: join(sb.xdg, 'opencode', 'opencode.json'),
    crush: join(h, '.config', 'crush', 'crush.json'),
    amp: join(h, '.config', 'amp', 'settings.json'),
    auggie: join(h, '.augment', 'settings.json'),
    hermes: win ? join(sb.localAppData, 'hermes', 'config.yaml') : join(h, '.hermes', 'config.yaml'),
    'oh-my-pi': join(h, '.omp', 'agent', 'mcp.json'),
    'kimi-cli': join(h, '.kimi-code', 'mcp.json'),
    forgecode: join(h, '.forge', '.mcp.json'),
    iflow: join(h, '.iflow', 'settings.json'),
    'copilot-cli': join(h, '.copilot', 'mcp-config.json'),
    'rovo-dev': join(h, '.rovodev', 'mcp.json'),
    'amazon-q': join(h, '.aws', 'amazonq', 'mcp.json'),
    warp: join(h, '.warp', '.mcp.json'),
    'junie-cli': join(h, '.junie', 'mcp', 'mcp.json'),
    'mimo-code': join(sb.xdg, 'mimocode', 'mimocode.jsonc'),
    'grok-build': join(h, '.grok', 'config.toml'),
    codewhale: join(h, '.codewhale', 'mcp.json'),
    nanocoder: win ? join(sb.appData, 'nanocoder', '.mcp.json')
      : darwin ? join(h, 'Library', 'Preferences', 'nanocoder', '.mcp.json')
      : join(h, '.config', 'nanocoder', '.mcp.json'),
    cursor: join(h, '.cursor', 'mcp.json'),
    windsurf: win ? join(sb.appData, 'devin', 'mcp_config.json') : join(sb.xdg, 'devin', 'mcp_config.json'),
    'vscode-copilot': join(h, '.copilot', 'mcp-config.json'),
    kiro: join(h, '.kiro', 'settings', 'mcp.json'),
    void: win ? join(sb.appData, 'void', 'mcp_servers.json') : join(h, '.config', 'void', 'mcp_servers.json'),
    qoder: join(h, '.qoder', 'settings.json'),
    codebuddy: join(h, '.codebuddy', 'mcp.json'),
    cline: join(h, '.cline', 'data', 'settings', 'cline_mcp_settings.json'),
    'kilo-code': join(h, '.config', 'kilo', 'kilo.jsonc'),
    continue: join(h, '.continue', 'mcpServers', 'dsh-bridge.json'),
    'jetbrains-ai': join(h, '.junie', 'mcp', 'mcp.json'),
    augment: join(h, '.augment', 'settings.json'),
    'mcphub-nvim': join(h, '.config', 'mcphub', 'servers.json'),
    antigravity: join(h, '.gemini', 'config', 'mcp_config.json'),
    openclaw: join(h, '.openclaw', 'openclaw.json'),
    'claude-desktop': win ? join(sb.appData, 'Claude', 'claude_desktop_config.json')
      : join(h, ...(process.platform === 'darwin' ? ['Library', 'Application Support'] : ['.config']), 'Claude', 'claude_desktop_config.json'),
    nanobot: join(h, '.nanobot', 'config.json'),
    zeroclaw: join(h, '.zeroclaw', 'config.toml'),
  }
  const p = map[client]
  assert.ok(p, `Missing expected user path for ${client}`)
  return p
}

function cliWriteBytes(client: McpClient, sb: ReturnType<typeof makeSandbox>, targetName: string, profile?: string, seed?: Buffer): Buffer {
  const scratch = mkdtempSync(join(sb.root, 'cli-cmp-'))
  const file = join(scratch, targetName)
  if (seed) writeFileSync(file, seed)
  const defaults: InitDefaults = {
    runtime: { command: sb.connectorNodePath, runAsNode: false },
    entryPath: sb.connectorCliPath,
    dshHome: sb.dshHome,
    customHome: true,
    windows: process.platform === 'win32',
    locationOptions: { darwin: process.platform === 'darwin', env: process.env },
  }
  const args = ['--client', client, '--config', file, '--write', ...(profile ? ['--remembered', '--profile', profile] : [])]
  const plan = planClientInit(args, defaults)
  assert.ok(typeof plan !== 'string')
  applyClientFile(plan)
  return readFileSync(file)
}

function requireResult(view: BridgeView): ClientConfigResult {
  assert.ok(view.clientConfig, 'Expected clientConfig result on BridgeView')
  return view.clientConfig
}

describe('1. 全部 55 款客户端分类与 39 款可写入工具逐字节一致于 CLI', () => {
  it('55 款客户端不重不漏分成可一键写入与命令方式两类，且排除 claude-code 与项目级工具', () => {
    const allIds = CLIENT_CONNECT_CATALOG.map(c => c.id)
    expect(USER_WRITABLE_CLIENTS.length + COMMAND_ONLY_CLIENTS.length).toBe(allIds.length)
    expect(new Set([...USER_WRITABLE_CLIENTS, ...COMMAND_ONLY_CLIENTS]).size).toBe(allIds.length)
    expect(USER_WRITABLE_CLIENTS.length).toBe(39)
    expect(COMMAND_ONLY_CLIENTS.length).toBe(16)
    for (const id of ['claude-code', 'trae', 'roo-code', 't3', 'generic', 'pi', 'zed', 'goose'] as const) {
      expect(isUserWritableClient(id), id).toBe(false)
      expect(COMMAND_ONLY_CLIENTS).toContain(id)
    }
    for (const id of ['cursor', 'codex', 'hermes', 'zeroclaw', 'opencode', 'mimo-code', 'codewhale', 'claude-desktop'] as const) {
      expect(isUserWritableClient(id), id).toBe(true)
    }
  })

  it('全部 39 款支持写入的工具：面板写入结果与命令行 init --write 逐字节一致，且撤回回到原样（含新建与已有文件）', async () => {
    const realBefore = captureRealHostBaseline()
    const sb = makeSandbox()
    const h = await startHost(sb)
    try {
      const initView = await h.control({ kind: 'read' })
      expect(initView.canWriteConfig).toBe(true)

      for (const client of USER_WRITABLE_CLIENTS) {
        const target = expectedUserPath(client, sb)
        mkdirSync(dirname(target), { recursive: true })
        if (existsSync(target)) rmSync(target)

        // 1) Create new file via panel preview -> write -> compare byte-for-byte with CLI
        const p1 = requireResult(await h.control({ kind: 'client-config', op: 'preview', client }))
        assert.equal(p1.status, 'preview', `${client} preview failed: ${JSON.stringify(p1)}`)
        expect(p1.mode).toBe('add')
        expect(p1.path).toBe(target)
        expect(p1.fileExists).toBe(false)
        expect(existsSync(target), `${client} preview must not write`).toBe(false)

        const w1 = requireResult(await h.control({ kind: 'client-config', op: 'write', client, token: p1.token }))
        assert.equal(w1.status, 'written', `${client} write failed: ${JSON.stringify(w1)}`)
        expect(w1.path).toBe(target)
        const expectedBytes = cliWriteBytes(client, sb, basename(target))
        expect(readFileSync(target).equals(expectedBytes), `${client} panel bytes != CLI bytes`).toBe(true)

        // Repeat preview in the same session -> the same written result, so undo is still at hand. Elsewhere -> already-configured
        expect(requireResult(await h.control({ kind: 'client-config', op: 'preview', client }))).toEqual(w1)
        expect(requireResult(await h.control({ kind: 'client-config', op: 'preview', client }, OTHER_SID)).status).toBe('already-configured')

        // Undo newly created file -> file removed back to absent
        const u1 = requireResult(await h.control({ kind: 'client-config', op: 'undo', client, token: w1.undoToken }))
        assert.equal(u1.status, 'undone', `${client} undo failed: ${JSON.stringify(u1)}`)
        expect(existsSync(target), `${client} newly created file should be removed on undo`).toBe(false)
      }

      // 2) With remembered profile (--remembered --profile cursor / codex / omp)
      for (const [profile, client] of [['cursor', 'cursor'], ['codex', 'codex'], ['omp', 'oh-my-pi']] as const) {
        await h.control({ kind: 'enroll-profile', profile, allowSend: false })
        const target = expectedUserPath(client, sb)
        mkdirSync(dirname(target), { recursive: true })
        if (existsSync(target)) rmSync(target)

        const prev = requireResult(await h.control({ kind: 'client-config', op: 'preview', client, profile }))
        assert.equal(prev.status, 'preview')
        const written = requireResult(await h.control({ kind: 'client-config', op: 'write', client, profile, token: prev.token }))
        assert.equal(written.status, 'written')
        const cliBytes = cliWriteBytes(client, sb, basename(target), profile)
        expect(readFileSync(target).equals(cliBytes), `profile ${profile} bytes != CLI`).toBe(true)

        const undone = requireResult(await h.control({ kind: 'client-config', op: 'undo', client, profile, token: written.undoToken }))
        assert.equal(undone.status, 'undone')
        expect(existsSync(target)).toBe(false)
      }

      // 3) All 18 command-only clients are refused cleanly
      for (const client of COMMAND_ONLY_CLIENTS) {
        const res = requireResult(await h.control({ kind: 'client-config', op: 'preview', client }))
        expect(res.status, client).toBe('refused')
        if (res.status === 'refused') expect(res.code, client).toBe('unsupported')
      }
    } finally {
      await h.close()
    }
    assertRealHostUntouched(realBefore)
  })
})

describe('2. 预览后改动拒绝、撤回逐字节还原与部分修改保护', () => {
  it('预览后文件被其他程序改动时拒绝写入并要求重新预览；撤回在原文件、空 {}、新增兄弟项和修改本条目时行为正确', async () => {
    const realBefore = captureRealHostBaseline()
    const sb = makeSandbox()
    const h = await startHost(sb)
    try {
      const target = expectedUserPath('cursor', sb)
      mkdirSync(dirname(target), { recursive: true })

      // A) Existing file with BOM, CRLF, big int, escapes, and sibling server
      const original = '\uFEFF{\r\n  "id": 9007199254740993123,\r\n  "mcpServers": {\r\n    "other": { "command": "demo", "args": ["a\\u0062"] }\r\n  }\r\n}\r\n'
      writeFileSync(target, original, 'utf8')

      const p1 = requireResult(await h.control({ kind: 'client-config', op: 'preview', client: 'cursor' }))
      assert.equal(p1.status, 'preview')
      expect(p1.fileExists).toBe(true)

      // External edit after preview -> write MUST be refused with 'changed'
      const modified = original.replace('"demo"', '"changed-externally"')
      writeFileSync(target, modified, 'utf8')
      const refused = requireResult(await h.control({ kind: 'client-config', op: 'write', client: 'cursor', token: p1.token }))
      expect(refused).toMatchObject({ status: 'refused', code: 'changed' })
      expect(readFileSync(target, 'utf8')).toBe(modified)

      // Re-preview on original and write -> backup created, undo restores byte-for-byte
      writeFileSync(target, original, 'utf8')
      const p2 = requireResult(await h.control({ kind: 'client-config', op: 'preview', client: 'cursor' }))
      assert.equal(p2.status, 'preview')
      const w2 = requireResult(await h.control({ kind: 'client-config', op: 'write', client: 'cursor', token: p2.token }))
      assert.equal(w2.status, 'written')
      assert.ok(w2.backup && w2.backup.endsWith('.bak'))
      expect(readFileSync(join(dirname(target), w2.backup), 'utf8')).toBe(original)

      const u2 = requireResult(await h.control({ kind: 'client-config', op: 'undo', client: 'cursor', token: w2.undoToken }))
      assert.equal(u2.status, 'undone')
      expect(readFileSync(target, 'utf8')).toBe(original)

      // B) Existing minimal '{}' file (no mcpServers key) -> write -> undo restores '{}' byte-for-byte
      const minimal = '{}\n'
      writeFileSync(target, minimal, 'utf8')
      const pm = requireResult(await h.control({ kind: 'client-config', op: 'preview', client: 'cursor' }))
      assert.equal(pm.status, 'preview')
      const wm = requireResult(await h.control({ kind: 'client-config', op: 'write', client: 'cursor', token: pm.token }))
      assert.equal(wm.status, 'written')
      const um = requireResult(await h.control({ kind: 'client-config', op: 'undo', client: 'cursor', token: wm.undoToken }))
      assert.equal(um.status, 'undone')
      expect(readFileSync(target, 'utf8')).toBe(minimal)

      // C) User adds a sibling server after write -> undo removes ONLY our entry and keeps sibling
      writeFileSync(target, '{"mcpServers":{}}\n', 'utf8')
      const ps = requireResult(await h.control({ kind: 'client-config', op: 'preview', client: 'cursor' }))
      assert.equal(ps.status, 'preview')
      const ws = requireResult(await h.control({ kind: 'client-config', op: 'write', client: 'cursor', token: ps.token }))
      assert.equal(ws.status, 'written')
      const parsed = JSON.parse(readFileSync(target, 'utf8'))
      parsed.mcpServers.userAdded = { command: 'my-tool', args: [] }
      writeFileSync(target, JSON.stringify(parsed, null, 2) + '\n', 'utf8')
      const us = requireResult(await h.control({ kind: 'client-config', op: 'undo', client: 'cursor', token: ws.undoToken }))
      assert.equal(us.status, 'undone')
      expect(JSON.parse(readFileSync(target, 'utf8'))).toEqual({ mcpServers: { userAdded: { command: 'my-tool', args: [] } } })

      // D) User edits OUR entry after write -> undo MUST refuse ('undo-modified') and keep user's edit
      writeFileSync(target, '{"mcpServers":{}}\n', 'utf8')
      const pe = requireResult(await h.control({ kind: 'client-config', op: 'preview', client: 'cursor' }))
      assert.equal(pe.status, 'preview')
      const we = requireResult(await h.control({ kind: 'client-config', op: 'write', client: 'cursor', token: pe.token }))
      assert.equal(we.status, 'written')
      const editedObj = JSON.parse(readFileSync(target, 'utf8'))
      editedObj.mcpServers['dsh-bridge'].customFlag = true
      const editedText = JSON.stringify(editedObj, null, 2) + '\n'
      writeFileSync(target, editedText, 'utf8')
      const ue = requireResult(await h.control({ kind: 'client-config', op: 'undo', client: 'cursor', token: we.undoToken }))
      expect(ue).toMatchObject({ status: 'refused', code: 'undo-modified' })
      expect(readFileSync(target, 'utf8')).toBe(editedText)
    } finally {
      await h.close()
    }
    assertRealHostUntouched(realBefore)
  })
})

describe('3. 做法 10：旧路径本桥条目一键换新（JSON / TOML / YAML 逐字节保留其余内容）', () => {
  it('JSON（Cursor）、TOML（Codex / ZeroClaw）、YAML（Hermes）旧路径条目可预览「更新配置」、写入并撤回还原，其余内容逐字节不变', async () => {
    const realBefore = captureRealHostBaseline()
    const sb = makeSandbox()
    const h = await startHost(sb)
    try {
      const oldNode = process.platform === 'win32' ? 'C:\\Old\\DeepSeek Harness.exe' : '/old/bin/node'
      const oldEntry = process.platform === 'win32' ? 'C:\\Old\\connector\\dsh-bridge.mjs' : '/old/connector/dsh-bridge.mjs'
      const oldDshHome = process.platform === 'win32' ? 'C:\\Old\\.dsh' : '/old/.dsh'

      // 1) JSON (Cursor): single-line old entry + big int + escape + CRLF + BOM
      const cursorPath = expectedUserPath('cursor', sb)
      mkdirSync(dirname(cursorPath), { recursive: true })
      const cursorBefore = '\uFEFF{\r\n  "keepBig": 9007199254740993123,\r\n  "mcpServers": {\r\n    "sibling": { "command": "ok", "args": ["a\\u0062"] },\r\n    "dsh-bridge": ' +
        JSON.stringify({ command: oldNode, args: [oldEntry], env: { DSH_HOME: oldDshHome, ELECTRON_RUN_AS_NODE: '1' } }) +
        '\r\n  }\r\n}\r\n'
      writeFileSync(cursorPath, cursorBefore, 'utf8')

      const cp = requireResult(await h.control({ kind: 'client-config', op: 'preview', client: 'cursor' }))
      assert.equal(cp.status, 'preview')
      expect(cp.mode).toBe('update')
      expect(cp.change?.previousEntry).toBe(oldEntry)
      expect(cp.change?.nextEntry).toBe(sb.connectorCliPath)
      expect(cp.change?.previousNode).toBe(oldNode)
      expect(cp.change?.nextNode).toBe(sb.connectorNodePath)

      // CLI init --write must STILL refuse this as conflict (CLI behavior unchanged!)
      expect(() => cliWriteBytes('cursor', sb, 'mcp.json', undefined, Buffer.from(cursorBefore, 'utf8'))).toThrow()

      // External modification after update preview -> refused
      writeFileSync(cursorPath, cursorBefore + ' ', 'utf8')
      expect(requireResult(await h.control({ kind: 'client-config', op: 'write', client: 'cursor', token: cp.token })))
        .toMatchObject({ status: 'refused', code: 'changed' })
      writeFileSync(cursorPath, cursorBefore, 'utf8')

      const cp2 = requireResult(await h.control({ kind: 'client-config', op: 'preview', client: 'cursor' }))
      assert.equal(cp2.status, 'preview')
      const cw = requireResult(await h.control({ kind: 'client-config', op: 'write', client: 'cursor', token: cp2.token }))
      assert.equal(cw.status, 'written')
      expect(cw.mode).toBe('update')
      assert.ok(cw.backup)
      const cursorAfter = readFileSync(cursorPath, 'utf8')
      expect(cursorAfter).toContain('9007199254740993123')
      expect(cursorAfter).toContain('a\\u0062')
      expect(cursorAfter).not.toMatch(/(?<!\r)\n/)
      expect(JSON.parse(cursorAfter.slice(1)).mcpServers['dsh-bridge']).toEqual({
        command: sb.connectorNodePath,
        args: [sb.connectorCliPath],
        env: { DSH_HOME: sb.dshHome },
      })
      // Undo restores original file byte-for-byte
      const cu = requireResult(await h.control({ kind: 'client-config', op: 'undo', client: 'cursor', token: cw.undoToken }))
      assert.equal(cu.status, 'undone')
      expect(cu.mode).toBe('update')
      expect(readFileSync(cursorPath, 'utf8')).toBe(cursorBefore)

      // 2) TOML (Codex): header comments, sibling server, CRLF
      const codexPath = expectedUserPath('codex', sb)
      mkdirSync(dirname(codexPath), { recursive: true })
      const codexBefore = [
        '# Codex header comment',
        'model = "o3" # keep inline',
        '',
        '[mcp_servers.other]',
        'command = "keep-me"',
        '',
        '[mcp_servers.dsh-bridge]',
        `command = ${JSON.stringify(oldNode)}`,
        `args = [${JSON.stringify(oldEntry)}]`,
        'startup_timeout_sec = 15',
        'tool_timeout_sec = 620',
        '[mcp_servers.dsh-bridge.env]',
        `DSH_HOME = ${JSON.stringify(oldDshHome)}`,
        'ELECTRON_RUN_AS_NODE = "1"',
        '',
        '# Footer comment',
        '[projects."a.b"]',
        'trust_level = "trusted"',
        '',
      ].join('\r\n')
      writeFileSync(codexPath, codexBefore, 'utf8')

      const tp = requireResult(await h.control({ kind: 'client-config', op: 'preview', client: 'codex' }))
      assert.equal(tp.status, 'preview')
      expect(tp.mode).toBe('update')
      expect(tp.change?.previousEntry).toBe(oldEntry)
      expect(tp.change?.nextEntry).toBe(sb.connectorCliPath)
      const tw = requireResult(await h.control({ kind: 'client-config', op: 'write', client: 'codex', token: tp.token }))
      assert.equal(tw.status, 'written')
      const codexAfter = readFileSync(codexPath, 'utf8')
      expect(codexAfter).toContain('# Codex header comment')
      expect(codexAfter).toContain('# Footer comment')
      expect(codexAfter).toContain(JSON.stringify(sb.connectorCliPath))
      expect(codexAfter).not.toContain(JSON.stringify(oldEntry))
      expect(codexAfter).not.toMatch(/(?<!\r)\n/)
      const tu = requireResult(await h.control({ kind: 'client-config', op: 'undo', client: 'codex', token: tw.undoToken }))
      assert.equal(tu.status, 'undone')
      expect(readFileSync(codexPath, 'utf8')).toBe(codexBefore)

      // 3) YAML (Hermes): header comments, platform_toolsets, sibling server, footer
      const hermesPath = expectedUserPath('hermes', sb)
      mkdirSync(dirname(hermesPath), { recursive: true })
      const hermesBefore = [
        '# Hermes header',
        'platform_toolsets:',
        '  cli: [hermes-cli]',
        'mcp_servers: # keep comment',
        '  other:',
        '    command: "keep"',
        '  dsh-bridge:',
        `    command: ${JSON.stringify(oldNode)}`,
        '    args:',
        `      - ${JSON.stringify(oldEntry)}`,
        '    timeout: 620',
        '    env:',
        `      DSH_HOME: ${JSON.stringify(oldDshHome)}`,
        '      ELECTRON_RUN_AS_NODE: "1"',
        '# Hermes footer',
        'memory: true',
        '',
      ].join('\n')
      writeFileSync(hermesPath, hermesBefore, 'utf8')

      const yp = requireResult(await h.control({ kind: 'client-config', op: 'preview', client: 'hermes' }))
      assert.equal(yp.status, 'preview')
      expect(yp.mode).toBe('update')
      const yw = requireResult(await h.control({ kind: 'client-config', op: 'write', client: 'hermes', token: yp.token }))
      assert.equal(yw.status, 'written')
      const hermesAfter = readFileSync(hermesPath, 'utf8')
      expect(hermesAfter).toContain('# Hermes header')
      expect(hermesAfter).toContain('# Hermes footer')
      expect(hermesAfter).toContain('  cli: [hermes-cli]')
      expect(hermesAfter).toContain(JSON.stringify(sb.connectorCliPath))
      expect(hermesAfter).not.toContain(JSON.stringify(oldEntry))
      const yu = requireResult(await h.control({ kind: 'client-config', op: 'undo', client: 'hermes', token: yw.undoToken }))
      assert.equal(yu.status, 'undone')
      expect(readFileSync(hermesPath, 'utf8')).toBe(hermesBefore)

      // 3b) JSON array-command (OpenCode V2): preserves siblings & updates command array + environment
      const openCodePath = expectedUserPath('opencode', sb)
      mkdirSync(dirname(openCodePath), { recursive: true })
      const openCodeBefore = JSON.stringify({
        model: 'keep-me',
        mcp: {
          servers: {
            other: { type: 'local', command: ['echo'] },
            'dsh-bridge': {
              type: 'local',
              command: [oldNode, oldEntry],
              environment: { DSH_HOME: oldDshHome, ELECTRON_RUN_AS_NODE: '1' },
              timeout: { execution: 620000 },
            },
          },
        },
      }, null, 2) + '\n'
      writeFileSync(openCodePath, openCodeBefore, 'utf8')
      const op = requireResult(await h.control({ kind: 'client-config', op: 'preview', client: 'opencode' }))
      assert.equal(op.status, 'preview')
      expect(op.mode).toBe('update')
      const ow = requireResult(await h.control({ kind: 'client-config', op: 'write', client: 'opencode', token: op.token }))
      assert.equal(ow.status, 'written')
      const ou = requireResult(await h.control({ kind: 'client-config', op: 'undo', client: 'opencode', token: ow.undoToken }))
      assert.equal(ou.status, 'undone')
      expect(readFileSync(openCodePath, 'utf8')).toBe(openCodeBefore)

      // 3c) TOML array-of-tables (ZeroClaw): preserves comments & siblings on old-path update & undo
      const zeroPath = expectedUserPath('zeroclaw', sb)
      mkdirSync(dirname(zeroPath), { recursive: true })
      const zeroBefore = [
        '# ZeroClaw header',
        '[mcp]',
        'enabled = true',
        '',
        '[[mcp.servers]]',
        'name = "keep-other"',
        'transport = "stdio"',
        'command = "echo"',
        'args = ["ok"]',
        '',
        '[[mcp.servers]]',
        'name = "dsh-bridge"',
        'transport = "stdio"',
        `command = ${JSON.stringify(oldNode)}`,
        `args = [${JSON.stringify(oldEntry)}]`,
        `env = { DSH_HOME = ${JSON.stringify(oldDshHome)}, ELECTRON_RUN_AS_NODE = "1" }`,
        '',
        '# ZeroClaw footer',
        '',
      ].join('\n')
      writeFileSync(zeroPath, zeroBefore, 'utf8')
      const zp = requireResult(await h.control({ kind: 'client-config', op: 'preview', client: 'zeroclaw' }))
      assert.equal(zp.status, 'preview')
      expect(zp.mode).toBe('update')
      const zw = requireResult(await h.control({ kind: 'client-config', op: 'write', client: 'zeroclaw', token: zp.token }))
      assert.equal(zw.status, 'written')
      expect(readFileSync(zeroPath, 'utf8')).toContain('# ZeroClaw header')
      expect(readFileSync(zeroPath, 'utf8')).toContain('# ZeroClaw footer')
      const zu = requireResult(await h.control({ kind: 'client-config', op: 'undo', client: 'zeroclaw', token: zw.undoToken }))
      assert.equal(zu.status, 'undone')
      expect(readFileSync(zeroPath, 'utf8')).toBe(zeroBefore)

      // 4) Refusals: different flags/profile, extra user key, extra env key, or non-bridge entry -> conflict
      const badJsonCases = [
        { command: oldNode, args: [oldEntry, '--remembered'], env: { DSH_HOME: oldDshHome } }, // flag mismatch
        { command: oldNode, args: [oldEntry, '--remembered', '--profile', 'cursor'], env: { DSH_HOME: oldDshHome } }, // profile mismatch
        { command: oldNode, args: [oldEntry], env: { DSH_HOME: oldDshHome }, disabled: true }, // extra key
        { command: oldNode, args: [oldEntry], env: { DSH_HOME: oldDshHome, MY_EXTRA: '1' } }, // extra env key
        { command: oldNode, args: ['/old/other-tool.mjs'], env: { DSH_HOME: oldDshHome } }, // not dsh-bridge.mjs
      ]
      for (const bad of badJsonCases) {
        writeFileSync(cursorPath, JSON.stringify({ mcpServers: { 'dsh-bridge': bad } }, null, 2) + '\n', 'utf8')
        const res = requireResult(await h.control({ kind: 'client-config', op: 'preview', client: 'cursor' }))
        expect(res, JSON.stringify(bad)).toMatchObject({ status: 'refused', code: 'conflict' })
      }
    } finally {
      await h.close()
    }
    assertRealHostUntouched(realBefore)
  })

  it('早期版本写的条目也能换新：Codex 0.5.0–0.5.7 的单行 env、Nanobot 与 JetBrains 缺超时的旧条目；路径没变时只有缺时限的能补上，其余仍按冲突拒绝', async () => {
    const realBefore = captureRealHostBaseline()
    const sb = makeSandbox()
    const h = await startHost(sb)
    const old = process.platform === 'win32'
      ? { node: 'C:\\Old\\node.exe', entry: 'C:\\Old\\dsh-bridge.mjs', home: 'C:\\Old\\.dsh' }
      : { node: '/old/node', entry: '/old/dsh-bridge.mjs', home: '/old/.dsh' }
    const now = { node: sb.connectorNodePath, entry: sb.connectorCliPath, home: sb.dshHome }
    const server = (side: typeof old) => ({ command: side.node, args: [side.entry], env: { DSH_HOME: side.home } })
    const shapes: [McpClient, (side: typeof old) => string][] = [
      ['codex', side => ['# keep', '[mcp_servers.dsh-bridge]', `command = ${JSON.stringify(side.node)}`, `args = [${JSON.stringify(side.entry)}]`,
        `env = { DSH_HOME = ${JSON.stringify(side.home)}, ELECTRON_RUN_AS_NODE = "1" }`, 'startup_timeout_sec = 15', 'tool_timeout_sec = 620', '', '[other]', 'a = 1', ''].join('\n')],
      ['nanobot', side => JSON.stringify({ tools: { mcpServers: { 'dsh-bridge': server(side), keep: { command: 'x' } } } }, null, 2) + '\n'],
      ['jetbrains-ai', side => JSON.stringify({ mcpServers: { keep: { command: 'x' }, 'dsh-bridge': server(side) } }, null, 2) + '\n'],
    ]
    try {
      for (const [client, text] of shapes) {
        const target = expectedUserPath(client, sb), before = text(old)
        mkdirSync(dirname(target), { recursive: true })
        writeFileSync(target, before)
        const p = requireResult(await h.control({ kind: 'client-config', op: 'preview', client }))
        assert.equal(p.status, 'preview', `${client}: ${JSON.stringify(p)}`)
        expect(p.mode).toBe('update')
        expect(p.change).toMatchObject({ previousEntry: old.entry, nextEntry: now.entry, previousNode: old.node, nextNode: now.node, previousDshHome: old.home, nextDshHome: now.home })
        const w = requireResult(await h.control({ kind: 'client-config', op: 'write', client, token: p.token }))
        assert.equal(w.status, 'written')
        expect(readFileSync(target, 'utf8')).not.toContain('Old')
        expect(requireResult(await h.control({ kind: 'client-config', op: 'preview', client }, OTHER_SID)).status).toBe('already-configured')
        const u = requireResult(await h.control({ kind: 'client-config', op: 'undo', client, token: w.undoToken }))
        assert.equal(u.status, 'undone')
        expect(readFileSync(target, 'utf8')).toBe(before)

        // Same paths: a missing time limit can be added. Anything else is for the user to review.
        writeFileSync(target, text(now).replace(', ELECTRON_RUN_AS_NODE = "1"', ''))
        expect(requireResult(await h.control({ kind: 'client-config', op: 'preview', client }))).toMatchObject(
          client === 'nanobot' ? { status: 'preview', mode: 'update', change: { previousEntry: now.entry, nextEntry: now.entry, limit: 'toolTimeout: 620' } }
            : { status: 'refused', code: client === 'jetbrains-ai' ? 'junie-timeout' : 'conflict' })
      }
    } finally {
      await h.close()
    }
    assertRealHostUntouched(realBefore)
  })

  it('换新后只有条目位置会变，整份 CRLF 仍是 CRLF；写完又被别人改过就拒绝撤回并保留改动', async () => {
    const realBefore = captureRealHostBaseline()
    const sb = makeSandbox()
    const h = await startHost(sb)
    try {
      const target = expectedUserPath('codex', sb)
      mkdirSync(dirname(target), { recursive: true })
      const oldRoot = process.platform === 'win32' ? 'C:\\Old\\' : '/old/'
      const entry = ['[mcp_servers.dsh-bridge]', `command = ${JSON.stringify(oldRoot + 'node')}`, `args = [${JSON.stringify(oldRoot + 'dsh-bridge.mjs')}]`,
        'startup_timeout_sec = 15', 'tool_timeout_sec = 620', '[mcp_servers.dsh-bridge.env]', `DSH_HOME = ${JSON.stringify(oldRoot + 'dsh')}`]
      const head = ['# head', 'big = 9007199254740993123', '', '[mcp_servers.other] # keep', "command = 'x'", '']
      const tail = ['', '# tail', '[projects."a.b"]', 'n = 1.50']
      const fresh = cliWriteBytes('codex', sb, 'config.toml').toString('utf8').split('\n')
      for (const [before, after] of [
        [[...head, ...entry, ...tail, ''], [...head, ...tail, ...fresh]],
        [[...entry, ''], fresh],
      ] as const) {
        writeFileSync(target, before.join('\r\n'))
        const p = requireResult(await h.control({ kind: 'client-config', op: 'preview', client: 'codex' }))
        assert.equal(p.status, 'preview')
        const w = requireResult(await h.control({ kind: 'client-config', op: 'write', client: 'codex', token: p.token }))
        assert.equal(w.status, 'written')
        expect(readFileSync(target, 'utf8')).toBe(after.join('\r\n'))

        const edited = readFileSync(target, 'utf8') + '[later]\r\na = 1\r\n'
        writeFileSync(target, edited)
        expect(requireResult(await h.control({ kind: 'client-config', op: 'undo', client: 'codex', token: w.undoToken })))
          .toMatchObject({ status: 'refused', code: 'undo-modified' })
        expect(readFileSync(target, 'utf8')).toBe(edited)

        // Back to exactly what the bridge wrote: undo works again.
        writeFileSync(target, after.join('\r\n'))
        expect(requireResult(await h.control({ kind: 'client-config', op: 'undo', client: 'codex', token: w.undoToken })).status).toBe('undone')
        expect(readFileSync(target, 'utf8')).toBe(before.join('\r\n'))
      }
    } finally {
      await h.close()
    }
    assertRealHostUntouched(realBefore)
  })
})

describe('4. 坏文件、多候选冲突、链接、只读、目录不存在与零密钥泄露', () => {
  it('COPILOT_HOME / KIMI_CODE_HOME 指到别处时只写那里，不写工具已经不读的默认目录', async () => {
    const realBefore = captureRealHostBaseline()
    const sb = makeSandbox()
    const h = await startHost(sb)
    try {
      for (const [client, variable] of [['copilot-cli', 'COPILOT_HOME'], ['kimi-cli', 'KIMI_CODE_HOME']] as const) {
        const usual = expectedUserPath(client, sb), moved = join(sb.root, variable)
        mkdirSync(dirname(usual), { recursive: true })
        writeFileSync(usual, '{}\n')
        process.env[variable] = moved
        expect(requireResult(await h.control({ kind: 'client-config', op: 'preview', client }))).toEqual({ status: 'refused', client, op: 'preview', code: 'missing-dir', path: moved })
        mkdirSync(moved)
        const p = requireResult(await h.control({ kind: 'client-config', op: 'preview', client }))
        assert.equal(p.status, 'preview')
        expect(p.path).toBe(join(moved, basename(usual)))
        delete process.env[variable]
      }

      // The name of what moved the file reaches the panel, its value does not.
      mkdirSync(join(sb.home, '.kiro', 'settings'), { recursive: true })
      process.env.KIRO_HOME = join(sb.root, 'kiro-elsewhere')
      const refused = requireResult(await h.control({ kind: 'client-config', op: 'preview', client: 'kiro' }))
      expect(refused).toEqual({ status: 'refused', client: 'kiro', op: 'preview', code: 'moved', by: 'KIRO_HOME' })
    } finally {
      await h.close()
    }
    assertRealHostUntouched(realBefore)
  })

  it.runIf(process.platform === 'win32')('别的程序开着配置文件时报“正被占用”，不误报只读；放开后可以继续', async () => {
    const sb = makeSandbox()
    const h = await startHost(sb)
    const target = expectedUserPath('cursor', sb)
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, '{}\n')
    const holdOpen = async () => {
      const holder = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
        `$f=[IO.File]::Open('${target.replaceAll("'", "''")}','Open','Read','Read'); 'held'; [void][Console]::In.ReadLine(); $f.Close()`])
      await new Promise((ok, fail) => { holder.stdout.once('data', ok); holder.once('error', fail); holder.once('exit', fail) })
      return () => new Promise(ok => { holder.removeAllListeners('exit'); holder.once('exit', ok); holder.stdin.end('\n') })
    }
    try {
      const p = requireResult(await h.control({ kind: 'client-config', op: 'preview', client: 'cursor' }))
      assert.equal(p.status, 'preview')
      const release = await holdOpen()
      const busy = requireResult(await h.control({ kind: 'client-config', op: 'write', client: 'cursor', token: p.token }))
      await release()
      expect(busy).toMatchObject({ status: 'refused', code: 'busy' })
      expect(readFileSync(target, 'utf8')).toBe('{}\n')
      const again = requireResult(await h.control({ kind: 'client-config', op: 'preview', client: 'cursor' }))
      assert.equal(again.status, 'preview')
      expect(requireResult(await h.control({ kind: 'client-config', op: 'write', client: 'cursor', token: again.token })).status).toBe('written')
    } finally {
      await h.close()
    }
  }, 20000)

  it('目录不存在时不建目录；JSONC/坏格式/同名冲突/多文件共存/链接/只读均拒绝且绝不泄露原文件假密钥', async () => {
    const realBefore = captureRealHostBaseline()
    const sb = makeSandbox()
    const h = await startHost(sb)
    const FAKE_SECRET = 'sk-secret-value-never-leak-998877'
    const assertNoLeak = (value: unknown) => {
      const text = JSON.stringify(value)
      expect(text).not.toContain(FAKE_SECRET)
      expect(text).not.toContain('private-field')
    }
    try {
      // 1) Missing config directory -> 'missing-dir' and NEVER creates directory
      const cursorDir = join(sb.home, '.cursor')
      expect(existsSync(cursorDir)).toBe(false)
      const missing = requireResult(await h.control({ kind: 'client-config', op: 'preview', client: 'cursor' }))
      expect(missing).toEqual({ status: 'refused', client: 'cursor', op: 'preview', code: 'missing-dir', path: cursorDir })
      expect(existsSync(cursorDir)).toBe(false)

      // 2) JSONC comments with fake secret
      mkdirSync(cursorDir, { recursive: true })
      const cursorPath = join(cursorDir, 'mcp.json')
      writeFileSync(cursorPath, `{\n  // ${FAKE_SECRET}\n  "mcpServers": { "x": { "token": "${FAKE_SECRET}" } }\n}\n`)
      const jsonc = requireResult(await h.control({ kind: 'client-config', op: 'preview', client: 'cursor' }))
      expect(jsonc).toMatchObject({ status: 'refused', code: 'jsonc' })
      assertNoLeak(jsonc)

      // 3) Malformed JSON with fake secret
      writeFileSync(cursorPath, `{"private-field": "${FAKE_SECRET}", broken`)
      const badJson = requireResult(await h.control({ kind: 'client-config', op: 'preview', client: 'cursor' }))
      expect(badJson).toMatchObject({ status: 'refused', code: 'format' })
      assertNoLeak(badJson)

      // 4) Same-name foreign conflict with fake secret
      writeFileSync(cursorPath, JSON.stringify({ mcpServers: { 'dsh-bridge': { command: 'other', env: { KEY: FAKE_SECRET } } } }))
      const conflict = requireResult(await h.control({ kind: 'client-config', op: 'preview', client: 'cursor' }))
      expect(conflict).toMatchObject({ status: 'refused', code: 'conflict' })
      assertNoLeak(conflict)

      // 5) Multiple existing user candidate files (opencode.json + opencode.jsonc) -> refused
      const opencodeDir = join(sb.xdg, 'opencode')
      mkdirSync(opencodeDir, { recursive: true })
      writeFileSync(join(opencodeDir, 'opencode.json'), JSON.stringify({ secret: FAKE_SECRET }))
      writeFileSync(join(opencodeDir, 'opencode.jsonc'), JSON.stringify({ secret: FAKE_SECRET }))
      const multi = requireResult(await h.control({ kind: 'client-config', op: 'preview', client: 'opencode' }))
      expect(multi).toMatchObject({ status: 'refused', code: 'multiple-configs' })
      assertNoLeak(multi)
      // Remove one -> prefers the existing file (opencode.jsonc)
      rmSync(join(opencodeDir, 'opencode.json'))
      const single = requireResult(await h.control({ kind: 'client-config', op: 'preview', client: 'opencode' }))
      assert.equal(single.status, 'preview')
      expect(single.path).toBe(join(opencodeDir, 'opencode.jsonc'))
      assertNoLeak(single)

      // 6) Read-only file -> refused ('readonly'), no backup created
      writeFileSync(cursorPath, `{"private-field":"${FAKE_SECRET}","mcpServers":{}}\n`)
      chmodSync(cursorPath, 0o444)
      try {
        const ro = requireResult(await h.control({ kind: 'client-config', op: 'preview', client: 'cursor' }))
        expect(ro).toMatchObject({ status: 'refused', code: 'readonly' })
        assertNoLeak(ro)
        expect(readdirSync(cursorDir).filter(f => f.endsWith('.bak'))).toEqual([])
      } finally {
        chmodSync(cursorPath, 0o644)
      }

      // 7) Hard link target file -> refused ('path')
      const linked = join(sb.root, 'outside.json')
      rmSync(cursorPath)
      writeFileSync(linked, `{"mcpServers":{},"secret":"${FAKE_SECRET}"}\n`)
      linkSync(linked, cursorPath)
      const hardlink = requireResult(await h.control({ kind: 'client-config', op: 'preview', client: 'cursor' }))
      expect(hardlink).toMatchObject({ status: 'refused', code: 'path' })
      assertNoLeak(hardlink)

      // 8) Junction/symlink parent dir -> refused ('path')
      const codexReal = join(sb.root, 'codex-real')
      const codexLink = join(sb.home, '.codex')
      mkdirSync(codexReal, { recursive: true })
      symlinkSync(codexReal, codexLink, process.platform === 'win32' ? 'junction' : 'dir')
      const dirLink = requireResult(await h.control({ kind: 'client-config', op: 'preview', client: 'codex' }))
      expect(dirLink).toMatchObject({ status: 'refused', code: 'path' })
      assertNoLeak(dirLink)

      // 9) Busy leftover temp file -> refused ('busy')
      rmSync(cursorPath)
      writeFileSync(cursorPath, '{"mcpServers":{}}\n')
      writeFileSync(cursorPath + '.dsh-bridge.tmp', 'stale')
      const busy = requireResult(await h.control({ kind: 'client-config', op: 'preview', client: 'cursor' }))
      expect(busy).toMatchObject({ status: 'refused', code: 'busy' })
      rmSync(cursorPath + '.dsh-bridge.tmp')

      // 10) ZeroClaw [mcp] without enabled = true -> refused ('disabled')
      const zeroDir = join(sb.home, '.zeroclaw')
      mkdirSync(zeroDir, { recursive: true })
      writeFileSync(join(zeroDir, 'config.toml'), `[mcp]\n# ${FAKE_SECRET}\nenabled = false\n`)
      const zDisabled = requireResult(await h.control({ kind: 'client-config', op: 'preview', client: 'zeroclaw' }))
      expect(zDisabled).toMatchObject({ status: 'refused', code: 'disabled' })
      assertNoLeak(zDisabled)

      // 11) Codewhale legacy fallback (~/.deepseek/mcp.json) -> uses legacy file + emits codewhale-migration notice
      const legacyCwDir = join(sb.home, '.deepseek')
      mkdirSync(legacyCwDir, { recursive: true })
      const legacyCwPath = join(legacyCwDir, 'mcp.json')
      writeFileSync(legacyCwPath, '{"mcpServers":{}}\n')
      const cwPrev = requireResult(await h.control({ kind: 'client-config', op: 'preview', client: 'codewhale' }))
      assert.equal(cwPrev.status, 'preview')
      expect(cwPrev.path).toBe(legacyCwPath)
      expect(cwPrev.notices).toContain('codewhale-migration')

      // 12) Codex undo refused ('codex-tools') if user added .tools approvals after write
      rmSync(codexLink)
      mkdirSync(codexLink, { recursive: true })
      const cPrev = requireResult(await h.control({ kind: 'client-config', op: 'preview', client: 'codex' }))
      assert.equal(cPrev.status, 'preview')
      const cWrit = requireResult(await h.control({ kind: 'client-config', op: 'write', client: 'codex', token: cPrev.token }))
      assert.equal(cWrit.status, 'written')
      const codexFile = join(codexLink, 'config.toml')
      writeFileSync(codexFile, readFileSync(codexFile, 'utf8') + '\n[mcp_servers.dsh-bridge.tools.bridge_health]\napproval_mode = "approve"\n')
      const cUndo = requireResult(await h.control({ kind: 'client-config', op: 'undo', client: 'codex', token: cWrit.undoToken }))
      expect(cUndo).toMatchObject({ status: 'refused', code: 'codex-tools' })
    } finally {
      await h.close()
    }
    assertRealHostUntouched(realBefore)
  })
})

describe('5. 权限边界：非主人、外部工具、其他会话、伪造路径与未就绪全部拦截', () => {
  it('面板动作拒绝额外 path/config 字段，外部 MCP 通道无法触发，非主人/远端/模拟/工作会话/跨会话凭证均被拒', async () => {
    const realBefore = captureRealHostBaseline()
    const sb = makeSandbox()
    mkdirSync(join(sb.home, '.cursor'), { recursive: true })

    // 1) Caller-supplied paths are rejected by parseAction
    for (const bad of [
      { kind: 'client-config', op: 'preview', client: 'cursor', path: '/etc/passwd' },
      { kind: 'client-config', op: 'preview', client: 'cursor', config: join(sb.home, '.cursor', 'mcp.json') },
      { kind: 'client-config', op: 'preview', client: '__proto__' },
      { kind: 'client-config', op: 'preview', client: 'cursor', profile: 't3' },
      { kind: 'client-config', op: 'preview', client: 'cursor', profile: '../evil' },
      { kind: 'client-config', op: 'write', client: 'cursor' }, // missing token
      { kind: 'client-config', op: 'undo', client: 'cursor' }, // missing token
      { kind: 'client-config', op: 'preview', client: 'cursor', token: 'a'.repeat(22) }, // token not allowed on preview
    ]) {
      expect(() => parseAction(bad), JSON.stringify(bad)).toThrow(TypeError)
    }

    // 2) External MCP tool channel (assertCommand) cannot invoke client-config
    expect(() => assertCommand({ kind: 'client-config', op: 'preview', client: 'cursor' })).toThrow('BAD_COMMAND')

    // 3) Remote host and simulation host refuse and omit canWriteConfig
    for (const over of [{ remote: true }, { live: false }] as const) {
      const away = await startHost(sb, over)
      const view = await away.control({ kind: 'read' })
      expect(view.canWriteConfig).toBeUndefined()
      await expect(away.control({ kind: 'client-config', op: 'preview', client: 'cursor' })).rejects.toThrow()
      await away.close()
    }

    // 4) Connector or Node not ready -> canWriteConfig omitted and op refused as 'not-ready'
    for (const over of [{ connectorCliPath: undefined }, { connectorNodePath: undefined }] as const) {
      const notReady = await startHost(sb, over)
      const view = await notReady.control({ kind: 'read' })
      expect(view.canWriteConfig).toBeUndefined()
      const res = requireResult(await notReady.control({ kind: 'client-config', op: 'preview', client: 'cursor' }))
      expect(res).toMatchObject({ status: 'refused', code: 'not-ready' })
      await notReady.close()
    }

    // 5) Non-owner peer, worker session, and cross-session preview/undo tokens are rejected
    saveDevice(sb.deviceDir, SID, true)
    const dbInit = new JobStore(join(sb.deviceDir, LIVE_JOBS_SQLITE))
    dbInit.addWorker('live:' + SID, 'work-144', Date.now())
    dbInit.close()

    const h = await startHost(sb, { extraSessions: ['work-144'] })
    try {
      // Non-owner peer
      const guestPeer = { principal: { kind: 'guest' }, signal: new AbortController().signal } as never
      await expect(h.host.control(SID, { kind: 'client-config', op: 'preview', client: 'cursor' }, guestPeer)).rejects.toThrow()

      // Worker session
      const workerView = await h.control({ kind: 'read' }, 'work-144')
      expect(workerView.canWriteConfig).toBeUndefined()
      await expect(h.control({ kind: 'client-config', op: 'preview', client: 'cursor' }, 'work-144')).rejects.toThrow()

      // Cross-session preview token replay
      const previewA = requireResult(await h.control({ kind: 'client-config', op: 'preview', client: 'cursor' }, SID))
      assert.equal(previewA.status, 'preview')
      const replayB = requireResult(await h.control({ kind: 'client-config', op: 'write', client: 'cursor', token: previewA.token }, OTHER_SID))
      expect(replayB).toMatchObject({ status: 'refused', code: 'stale-preview' })
      expect(existsSync(join(sb.home, '.cursor', 'mcp.json'))).toBe(false)

      // Cross-session profile config write refused when profile belongs to SID
      await h.control({ kind: 'enroll-profile', profile: 'cursor', allowSend: false }, SID)
      await expect(h.control({ kind: 'client-config', op: 'preview', client: 'cursor', profile: 'cursor' }, OTHER_SID)).rejects.toThrow()
    } finally {
      await h.close()
    }
    assertRealHostUntouched(realBefore)
  })
})
