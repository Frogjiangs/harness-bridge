// @vitest-environment jsdom
/** 0.6.6: an entry from an earlier version that lacks only the time limit is offered as an update, one click in the panel. */
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it } from 'vitest'
import type { McpClient } from '../src/client-catalog.ts'
import { applyClientFile } from '../src/client-config-file.ts'
import { callLimits, planClientInit, type ClientFilePlan } from '../src/client-config-gen.ts'
import { createClientConfigController } from '../src/client-config-panel.ts'
import { ClientConfigWriter } from '../src/client/panel/ClientConfigWriter.tsx'
import { USER_WRITABLE_CLIENTS, type ClientConfigOp, type ClientConfigResult } from '../src/client-write-support.ts'
import { scanInstalledClients } from '../src/doctor-clients.ts'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const RULES = readFileSync(join(import.meta.dirname, '..', 'src', 'client-locations.ts'), 'utf8')
const VARIABLES = new Set([...RULES.matchAll(/\$([A-Z][A-Z_]+)/g)].map(match => match[1]!)
  .concat('MIMOCODE_HOME', 'MIMOCODE_CONFIG_DIR', 'XDG_CONFIG_HOME', 'DSH_HOME', 'HB_LANG', 'PI_CODING_AGENT_DIR'))
let root: string, cwd: string, saved: NodeJS.ProcessEnv
let runtime: { connectorCliPath: string; connectorNodePath: string; dshHome: string; customHome: boolean }

beforeEach(() => {
  saved = { ...process.env }
  root = mkdtempSync(join(realpathSync(tmpdir()), 'hb218-'))
  const home = join(root, 'home'), roaming = join(home, 'AppData', 'Roaming'), local = join(home, 'AppData', 'Local')
  for (const name of Object.keys(process.env)) if (VARIABLES.has(name.toUpperCase())) delete process.env[name]
  Object.assign(process.env, { HOME: home, USERPROFILE: home, APPDATA: roaming, LOCALAPPDATA: local })
  for (const dir of [roaming, local, join(root, 'now')]) mkdirSync(dir, { recursive: true })
  runtime = { connectorCliPath: join(root, 'now', 'dsh-bridge.mjs'), connectorNodePath: join(root, 'now', 'node.exe'), dshHome: join(root, 'dsh'), customHome: true }
  writeFileSync(runtime.connectorCliPath, '')
  cwd = process.cwd()
})
afterEach(() => {
  process.chdir(cwd)
  for (const name of Object.keys(process.env)) if (!(name in saved)) delete process.env[name]
  Object.assign(process.env, saved)
  rmSync(root, { recursive: true, force: true, maxRetries: 5 })
})

function panel(client: McpClient) {
  const { handle, canUpdate } = createClientConfigController({ markKey: Buffer.alloc(32, 7), resolveRuntime: () => runtime })
  const run = (op: ClientConfigOp, token?: string) => handle('s1', { kind: 'client-config', op, client, ...(token ? { token } : {}) }) as any
  const state = async () => (await scanInstalledClients({ connector: runtime.connectorCliPath, canUpdate })).find(c => c.id === client)?.state
  return { run, state }
}

const CLIENTS = USER_WRITABLE_CLIENTS.filter(id => callLimits[id])

it('covers the clients whose files the panel writes', () => {
  expect([...CLIENTS].sort()).toEqual(['cline', 'copilot-cli', 'gemini-cli', 'kimi-cli', 'nanobot', 'openclaw', 'qwen-code', 'vscode-copilot', 'zeroclaw'])
})

it.each(CLIENTS)('%s: adds the limit, keeps the rest, and undoes it byte for byte', async client => {
  process.chdir(root)
  const { run, state } = panel(client), { field, value } = callLimits[client]!
  let shown = run('preview')
  if (shown.code === 'missing-dir') { mkdirSync(shown.path, { recursive: true }); shown = run('preview') }
  const { path } = run('write', shown.token)
  expect(await state()).toBe('configured')

  const line = new RegExp(`,?\\n *"?${field}"?(?: =|:) ${value}(?=,?\\n)`)
  const whole = readFileSync(path, 'utf8'), old = whole.replace(line, '')
  expect(old).not.toBe(whole)
  writeFileSync(path, old)
  expect(await state()).toBe('outdated')

  const update = run('preview'), setting = field + (client === 'zeroclaw' ? ' = ' : ': ') + value
  expect(update).toMatchObject({ status: 'preview', mode: 'update', change: { previousEntry: runtime.connectorCliPath, nextEntry: runtime.connectorCliPath, limit: setting } })
  const written = run('write', update.token)
  expect(readFileSync(path, 'utf8')).toBe(whole)
  expect(run('preview').status).toBe('written')
  expect(run('undo', written.undoToken).status).toBe('undone')
  expect(readFileSync(path, 'utf8')).toBe(old)

  // A limit someone chose is theirs, even when it is short.
  writeFileSync(path, whole.replace(new RegExp(`(${field}"?(?: =|:) )${value}`), '$161'))
  expect(run('preview')).toMatchObject({ status: 'refused', code: 'conflict' })
  expect(await state()).toBe('check')
})

it.each(['zeroclaw', 'cline', 'trae'] as const)('init --write says what an earlier %s entry lacks and how to replace it', client => {
  const file = join(root, client === 'zeroclaw' ? 'config.toml' : 'mcp.json')
  const init = (mode: string, ...more: string[]) => applyClientFile(planClientInit(['--client', client, '--config', file, mode, ...more], {
    runtime: { command: join(root, 'node'), runAsNode: false }, entryPath: join(root, 'dsh-bridge.mjs'), dshHome: runtime.dshHome, customHome: true, windows: process.platform === 'win32',
  }) as ClientFilePlan)
  init('--write')
  const whole = readFileSync(file, 'utf8'), old = whole.replace(new RegExp(`,?\\n *"?${callLimits[client]!.field}"?(?: =|:) "?\\d+"?(?=,?\\n)`), '')
  expect(old).not.toBe(whole)
  writeFileSync(file, old)
  const setting = { zeroclaw: 'tool_timeout_secs = 600', cline: 'timeout: 620', trae: 'env.RUN_MCP_TIMEOUT_MS: "620000"' }[client]
  expect(() => init('--write', '--lang', 'zh')).toThrow(`缺少 ${setting}，文件未修改。请用相同的参数，先换成 --remove 运行一次`)
  expect(() => init('--dry-run', '--lang', 'en')).toThrow(`without ${setting}. File unchanged.`)
  // Another difference is explained as before.
  expect(() => init('--write', '--lang', 'zh', '--remembered', '--profile', client)).toThrow('同名条目与本桥配置不完全一致')
  init('--remove'); init('--write')
  expect(readFileSync(file, 'utf8')).toBe(whole)
})

it('an entry that moved and lacks the limit gets both', () => {
  const { run } = panel('nanobot'), path = join(root, 'home', '.nanobot', 'config.json')
  mkdirSync(join(root, 'home', '.nanobot'), { recursive: true })
  writeFileSync(path, JSON.stringify({ tools: { mcpServers: { 'dsh-bridge': { command: '/old/node', args: ['/old/dsh-bridge.mjs'], env: { DSH_HOME: runtime.dshHome } } } } }))
  expect(run('preview')).toMatchObject({ mode: 'update', change: { previousEntry: '/old/dsh-bridge.mjs', nextEntry: runtime.connectorCliPath, limit: 'toolTimeout: 620' } })
})

it.each([['zh', '给桥接条目加上 timeout: 620000', '改前路径'], ['en', 'Add timeout: 620000 to the bridge entry', 'Previous path']] as const)(
  'the panel says what is added, and shows paths only when they change (%s)', async (locale, words, paths) => {
    const change = { previousEntry: '/now/dsh-bridge.mjs', nextEntry: '/now/dsh-bridge.mjs', limit: 'timeout: 620000' }
    for (const moved of [false, true]) {
      const preview: ClientConfigResult = { status: 'preview', client: 'gemini-cli', mode: 'update', path: '/home/x/.gemini/settings.json', fileExists: true,
        snippet: '{}', token: 'x'.repeat(22), change: moved ? { ...change, previousEntry: '/old/dsh-bridge.mjs' } : change }
      const host = document.createElement('div'), app = createRoot(host)
      await act(async () => app.render(<ClientConfigWriter client="gemini-cli" locale={locale} locked={false} onClientConfig={async () => preview} fallbackCommand={null} />))
      await act(async () => host.querySelector<HTMLButtonElement>('[data-hb-config="preview"]')!.click())
      expect(host.textContent!.includes(words)).toBe(!moved)
      expect(host.textContent!.includes(paths)).toBe(moved)
      act(() => app.unmount())
    }
  })

it('VS Code Copilot and Windsurf are written where they read today, with what to know about the file', () => {
  const home = join(root, 'home'), read = (path: string) => JSON.parse(readFileSync(path, 'utf8')).mcpServers['dsh-bridge']
  mkdirSync(join(home, '.copilot'), { recursive: true })
  const vscode = panel('vscode-copilot'), shown = vscode.run('preview')
  expect(shown).toMatchObject({ mode: 'add', path: join(home, '.copilot', 'mcp-config.json'), notices: expect.arrayContaining(['copilot-shared']) })
  vscode.run('write', shown.token)
  expect(read(shown.path)).toMatchObject({ tools: ['*'], timeout: 620000 })
  // One entry serves both, so the other tool has nothing to add.
  expect(panel('copilot-cli').run('preview')).toMatchObject({ status: 'already-configured', path: shown.path })

  const folder = process.platform === 'win32' ? join(home, 'AppData', 'Roaming', 'devin') : join(home, '.config', 'devin')
  const windsurf = panel('windsurf')
  expect(windsurf.run('preview')).toMatchObject({ status: 'refused', code: 'missing-dir', path: folder })
  mkdirSync(folder, { recursive: true })
  expect(windsurf.run('preview')).toMatchObject({ mode: 'add', path: join(folder, 'mcp_config.json'), notices: expect.arrayContaining(['windsurf-moved']) })
})
