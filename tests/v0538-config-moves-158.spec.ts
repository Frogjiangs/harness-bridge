// @vitest-environment node
/** WORK-158 · v0.5.38: the panel writes the file the client reads, undoes only what it wrote, and never loses the way back. */
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { McpClient } from '../src/client-catalog.ts'
import { createClientConfigController } from '../src/client-config-panel.ts'
import { USER_WRITABLE_CLIENTS, type ClientConfigOp, type ClientConfigResult } from '../src/client-write-support.ts'

const WIN = process.platform === 'win32'
// Every variable the rules name, so none from this computer can point a test at a real settings file.
const RULES = readFileSync(join(import.meta.dirname, '..', 'src', 'client-locations.ts'), 'utf8')
const VARIABLES = new Set([...RULES.matchAll(/\$([A-Z][A-Z_]+)/g)].map(match => match[1]!)
  .concat('MIMOCODE_HOME', 'MIMOCODE_CONFIG_DIR', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME', 'DSH_HOME', 'HB_LANG'))

let root: string, home: string, roaming: string, local: string
let saved: NodeJS.ProcessEnv
let runtime: { connectorCliPath: string; connectorNodePath: string; dshHome: string; customHome: boolean }

beforeEach(() => {
  saved = { ...process.env }
  root = mkdtempSync(join(realpathSync(tmpdir()), 'hb158-'))
  home = join(root, 'home'); roaming = join(home, 'AppData', 'Roaming'); local = join(home, 'AppData', 'Local')
  for (const name of Object.keys(process.env)) if (VARIABLES.has(name.toUpperCase())) delete process.env[name]
  Object.assign(process.env, { HOME: home, USERPROFILE: home, APPDATA: roaming, LOCALAPPDATA: local })
  for (const dir of [roaming, local]) mkdirSync(dir, { recursive: true })
  runtime = { connectorCliPath: join(root, 'now', 'dsh-bridge.mjs'), connectorNodePath: join(root, 'now', 'node.exe'), dshHome: join(root, 'dsh'), customHome: true }
})

afterEach(() => {
  for (const name of Object.keys(process.env)) if (!(name in saved)) delete process.env[name]
  Object.assign(process.env, saved)
  rmSync(root, { recursive: true, force: true, maxRetries: 5 })
})

type Of<S extends ClientConfigResult['status']> = Extract<ClientConfigResult, { status: S }>

function panel() {
  const { handle } = createClientConfigController({ markKey: Buffer.alloc(32, 7), resolveRuntime: () => runtime })
  const run = (op: ClientConfigOp, client: McpClient, token?: string, session = 's1') =>
    handle(session, { kind: 'client-config', op, client, ...(token ? { token } : {}) })
  function must<S extends ClientConfigResult['status']>(status: S, result: ClientConfigResult): Of<S> {
    assert.equal(result.status, status, JSON.stringify(result))
    return result as Of<S>
  }
  return {
    run, must,
    write(client: McpClient) {
      const shown = must('preview', run('preview', client))
      return must('written', run('write', client, shown.token))
    },
  }
}

function put(path: string, text = '{}\n') {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, text)
  return path
}

/** A settings file that is valid for the client and has no bridge entry. */
const plain = (path: string) => /\.(toml|ya?ml)$/.test(path) ? '# mine\n' : '{}\n'
const at = (...parts: string[]) => join(home, ...parts)
const hermesHome = () => WIN ? join(local, 'hermes') : at('.hermes')

describe('写到工具真正读取的那份文件', () => {
  const MOVED: [client: McpClient, variable: string, file: string, usual: () => string][] = [
    ['codex', 'CODEX_HOME', 'config.toml', () => at('.codex', 'config.toml')],
    ['gemini-cli', 'GEMINI_CLI_HOME', '.gemini/settings.json', () => at('.gemini', 'settings.json')],
    ['qwen-code', 'QWEN_HOME', 'settings.json', () => at('.qwen', 'settings.json')],
    ['opencode', 'OPENCODE_CONFIG_DIR', 'opencode.json', () => at('.config', 'opencode', 'opencode.json')],
    ['opencode', 'XDG_CONFIG_HOME', 'opencode/opencode.json', () => at('.config', 'opencode', 'opencode.json')],
    ['crush', 'CRUSH_GLOBAL_CONFIG', 'crush.json', () => at('.config', 'crush', 'crush.json')],
    ['crush', 'XDG_CONFIG_HOME', 'crush/crush.json', () => at('.config', 'crush', 'crush.json')],
    ['amp', 'AMP_SETTINGS_FILE', '=mine.json', () => at('.config', 'amp', 'settings.json')],
    ['hermes', 'HERMES_HOME', 'config.yaml', () => join(hermesHome(), 'config.yaml')],
    ['oh-my-pi', 'PI_CODING_AGENT_DIR', 'mcp.json', () => at('.omp', 'agent', 'mcp.json')],
    ['kimi-cli', 'KIMI_CODE_HOME', 'mcp.json', () => at('.kimi-code', 'mcp.json')],
    ['forgecode', 'FORGE_CONFIG', '.mcp.json', () => at('.forge', '.mcp.json')],
    ['copilot-cli', 'COPILOT_HOME', 'mcp-config.json', () => at('.copilot', 'mcp-config.json')],
    ['junie-cli', 'JUNIE_HOME', 'mcp/mcp.json', () => at('.junie', 'mcp', 'mcp.json')],
    ['mimo-code', 'MIMOCODE_HOME', 'config/mimocode.jsonc', () => at('.config', 'mimocode', 'mimocode.jsonc')],
    ['grok-build', 'GROK_HOME', 'config.toml', () => at('.grok', 'config.toml')],
    ['codewhale', 'CODEWHALE_MCP_CONFIG', '=whale.json', () => at('.codewhale', 'mcp.json')],
    ['codewhale', 'CODEWHALE_HOME', 'mcp.json', () => at('.codewhale', 'mcp.json')],
    ['nanocoder', 'NANOCODER_CONFIG_DIR', '.mcp.json', () => WIN ? join(roaming, 'nanocoder', '.mcp.json')
      : process.platform === 'darwin' ? at('Library', 'Preferences', 'nanocoder', '.mcp.json') : at('.config', 'nanocoder', '.mcp.json')],
    ['qoder', 'QODER_CONFIG_DIR', 'settings.json', () => at('.qoder', 'settings.json')],
    ['cline', 'CLINE_MCP_SETTINGS_PATH', '=cline.json', () => at('.cline', 'data', 'settings', 'cline_mcp_settings.json')],
    ['cline', 'CLINE_DATA_DIR', 'settings/cline_mcp_settings.json', () => at('.cline', 'data', 'settings', 'cline_mcp_settings.json')],
    ['cline', 'CLINE_DIR', 'data/settings/cline_mcp_settings.json', () => at('.cline', 'data', 'settings', 'cline_mcp_settings.json')],
    ['kilo-code', 'XDG_CONFIG_HOME', 'kilo/kilo.jsonc', () => at('.config', 'kilo', 'kilo.jsonc')],
    ['continue', 'CONTINUE_GLOBAL_DIR', 'mcpServers/dsh-bridge.json', () => at('.continue', 'mcpServers', 'dsh-bridge.json')],
    ['openclaw', 'OPENCLAW_CONFIG_PATH', '=claw.json', () => at('.openclaw', 'openclaw.json')],
    ['openclaw', 'OPENCLAW_STATE_DIR', 'openclaw.json', () => at('.openclaw', 'openclaw.json')],
    ['openclaw', 'OPENCLAW_HOME', '.openclaw/openclaw.json', () => at('.openclaw', 'openclaw.json')],
    ['zeroclaw', 'ZEROCLAW_CONFIG_DIR', 'config.toml', () => at('.zeroclaw', 'config.toml')],
  ]
  it.each(MOVED)('%s：%s 改了位置就写那里，默认位置的文件不动', (client, variable, file, usual) => {
    const names = file.startsWith('='), moved = join(root, 'moved', ...(names ? file.slice(1) : file).split('/'))
    const old = put(usual(), plain(usual()))
    process.env[variable] = names ? moved : join(root, 'moved')
    const { run, must, write } = panel()
    expect(run('preview', client)).toMatchObject({ status: 'refused', code: 'missing-dir', path: dirname(moved) })
    put(moved, plain(moved))
    expect(must('preview', run('preview', client)).notices).toContain('location-variable')
    expect(write(client).path).toBe(moved)
    expect(readFileSync(moved, 'utf8')).toContain('dsh-bridge')
    expect(readFileSync(old, 'utf8')).toBe(plain(old))
  })

  const REFUSED: [client: McpClient, variable: string, value: string, folder: string][] = [
    ['amp', 'XDG_CONFIG_HOME', '*', '.config/amp'],
    ['oh-my-pi', 'OMP_PROFILE', 'work', '.omp/agent'],
    ['oh-my-pi', 'PI_PROFILE', 'work', '.omp/agent'],
    ['oh-my-pi', 'PI_CONFIG_DIR', '.pi-work', '.omp/agent'],
    ['junie-cli', 'JUNIE_MCP_DEFAULT_LOCATIONS', 'false', '.junie/mcp'],
    ['jetbrains-ai', 'JUNIE_HOME', '*', '.junie/mcp'],
    ['codewhale', 'CODEWHALE_CONFIG_PATH', '*', '.codewhale'],
    ['kiro', 'KIRO_HOME', '*', '.kiro/settings'],
    ['qoder', 'QODER_CLI_HOME', '*', '.qoder'],
    ['codebuddy', 'CODEBUDDY_CONFIG_DIR', '*', '.codebuddy'],
    ['openclaw', 'OPENCLAW_PROFILE', 'work', '.openclaw'],
    ['zeroclaw', 'ZEROCLAW_DATA_DIR', '*', '.zeroclaw'],
    ['zeroclaw', 'ZEROCLAW_WORKSPACE', '*', '.zeroclaw'],
    ['gemini-cli', 'GEMINI_CLI_HOME', 'relative/home', '.gemini'],
  ]
  it.each(REFUSED)('%s：%s 指向定不下来的位置时拒绝，并说出变量名', (client, variable, value, folder) => {
    mkdirSync(at(...folder.split('/')), { recursive: true })
    process.env[variable] = value === '*' ? join(root, 'elsewhere') : value
    expect(panel().run('preview', client)).toEqual({ status: 'refused', client, op: 'preview', code: 'moved', by: variable })
  })

  it('变量的值等于默认位置或默认档时照常写默认文件', () => {
    for (const [client, variable, value, file] of [
      ['amp', 'XDG_CONFIG_HOME', at('.config'), at('.config', 'amp', 'settings.json')],
      ['kiro', 'KIRO_HOME', at('.kiro'), at('.kiro', 'settings', 'mcp.json')],
      ['openclaw', 'OPENCLAW_PROFILE', 'default', at('.openclaw', 'openclaw.json')],
      ['jetbrains-ai', 'JUNIE_MCP_DEFAULT_LOCATIONS', 'true', at('.junie', 'mcp', 'mcp.json')],
    ] as const) {
      put(file)
      process.env[variable] = value
      expect(panel().run('preview', client)).toMatchObject({ status: 'preview', path: file })
      delete process.env[variable]
    }
  })

  it('同时设了几个变量时按工具自己的先后', () => {
    process.env.XDG_CONFIG_HOME = join(root, 'xdg')
    process.env.CRUSH_GLOBAL_CONFIG = join(root, 'crush')
    process.env.OPENCLAW_PROFILE = 'work'
    process.env.OPENCLAW_STATE_DIR = join(root, 'state')
    process.env.OPENCLAW_HOME = join(root, 'claw-home')
    for (const dir of ['xdg/crush', 'crush', 'state', 'claw-home/.openclaw']) mkdirSync(join(root, dir), { recursive: true })
    expect(panel().run('preview', 'crush')).toMatchObject({ path: join(root, 'crush', 'crush.json') })
    expect(panel().run('preview', 'openclaw')).toMatchObject({ path: join(root, 'state', 'openclaw.json') })
  })

  it.runIf(WIN)('Windows 上变量名大小写写法不同也认', () => {
    const moved = put(join(root, 'moved', '.gemini', 'settings.json'))
    mkdirSync(at('.gemini'))
    process.env.Gemini_Cli_Home = join(root, 'moved')
    expect(panel().run('preview', 'gemini-cli')).toMatchObject({ status: 'preview', path: moved })
  })

  it('Hermes：active_profile 选了别的配置档就拒绝，默认档照写；HERMES_HOME 直接指向配置档时写它', () => {
    const file = put(join(hermesHome(), 'config.yaml'), '# mine\n'), sticky = join(hermesHome(), 'active_profile')
    const { run } = panel()
    for (const name of ['', 'default\n', '\uFEFFdefault']) {
      writeFileSync(sticky, name)
      expect(run('preview', 'hermes')).toMatchObject({ status: 'preview', path: file })
    }
    writeFileSync(sticky, 'work\n')
    expect(run('preview', 'hermes')).toMatchObject({ status: 'refused', code: 'moved', by: 'active_profile' })
    // Naming the root itself still leaves the choice to active_profile.
    process.env.HERMES_HOME = hermesHome()
    expect(run('preview', 'hermes')).toMatchObject({ status: 'refused', code: 'moved', by: 'active_profile' })
    process.env.HERMES_HOME = join(hermesHome(), 'profiles', 'work')
    const profile = put(join(process.env.HERMES_HOME, 'config.yaml'), '# work\n')
    expect(run('preview', 'hermes')).toMatchObject({ status: 'preview', path: profile })
  })

  it('工具自己的设置文件把 MCP 文件指到别处时拒绝；写的就是默认值则照常，且不泄露那份文件的内容', () => {
    const elsewhere = join(root, 'secret-place', 'mcp.json')
    for (const [client, file, pointer, line] of [
      ['rovo-dev', at('.rovodev', 'mcp.json'), 'config.yml', (path: string) => `mcp:\n  # where\n  mcpConfigPath: "${path}" # here\n`],
      ['codewhale', at('.codewhale', 'mcp.json'), 'config.toml', (path: string) => `model = "x"\nmcp_config_path = ${JSON.stringify(path)}\n`],
      ['qwen-code', at('.qwen', 'settings.json'), '.env', (path: string) => `API=1\nexport QWEN_HOME=${path}\n`],
    ] as const) {
      put(file)
      const settings = join(dirname(file), pointer), { run } = panel()
      writeFileSync(settings, line(elsewhere))
      const refused = run('preview', client)
      expect(refused).toMatchObject({ status: 'refused', code: 'moved', by: client === 'qwen-code' ? `QWEN_HOME (${pointer})` : pointer })
      expect(JSON.stringify(refused)).not.toContain('secret-place')
      for (const usual of ['~/' + file.slice(home.length + 1).replaceAll('\\', '/'), file]) {
        writeFileSync(settings, line(client === 'qwen-code' ? dirname(usual) : usual))
        expect(run('preview', client), usual).toMatchObject({ status: 'preview', path: file })
      }
      writeFileSync(settings, '# ' + line(elsewhere).trim().split('\n').at(-1)!.trim() + '\n')
      expect(run('preview', client)).toMatchObject({ status: 'preview', path: file })
    }
    // A variable that names the file outranks the client's own settings.
    writeFileSync(at('.codewhale', 'config.toml'), `mcp_config_path = ${JSON.stringify(elsewhere)}\n`)
    process.env.CODEWHALE_MCP_CONFIG = put(join(root, 'whale.json'))
    expect(panel().run('preview', 'codewhale')).toMatchObject({ status: 'preview', path: process.env.CODEWHALE_MCP_CONFIG })
  })

  it('工具优先用的另一个文件夹存在时写那里：ForgeCode、Void、Windows 版 Claude Desktop', () => {
    const cases: [McpClient, string, string][] = [
      ['forgecode', at('.forge', '.mcp.json'), at('forge', '.mcp.json')],
      ['void', WIN ? join(roaming, 'void', 'mcp_servers.json') : at('.config', 'void', 'mcp_servers.json'), at('.void-editor', 'mcp.json')],
      ...(WIN ? [
        ['claude-desktop', join(roaming, 'Claude', 'claude_desktop_config.json'),
          join(local, 'Packages', 'Claude_pzs8sxrjxfjjc', 'LocalCache', 'Roaming', 'Claude', 'claude_desktop_config.json')],
        ['claude-desktop', join(roaming, 'Claude', 'claude_desktop_config.json'),
          join(local, 'Claude-Data', 'claude_pzs8sxrjxfjjc', 'claude_desktop_config.json')],
      ] as [McpClient, string, string][] : []),
    ]
    for (const [client, usual, preferred] of cases) {
      put(usual)
      mkdirSync(dirname(preferred), { recursive: true })
      const { write } = panel()
      expect(write(client).path).toBe(preferred)
      expect(readFileSync(usual, 'utf8')).toBe('{}\n')
    }
  })

  it('只有存在这类变量的工具才提示核对路径', () => {
    const quiet = ['auggie', 'iflow', 'rovo-dev', 'amazon-q', 'warp', 'cursor', 'void', 'augment', 'mcphub-nvim', 'antigravity', 'nanobot',
      // On Linux it may follow XDG_CONFIG_HOME.
      ...(process.platform === 'linux' ? [] : ['claude-desktop']), ...(WIN ? ['windsurf'] : [])]
    const { run, must } = panel()
    const without = USER_WRITABLE_CLIENTS.filter(client => {
      // The first answer names no folder, so make every default one.
      for (const dir of ['.augment', '.iflow', '.rovodev', '.aws/amazonq', '.warp', '.cursor', '.config/mcphub', '.gemini/config', '.nanobot', '.codex', '.gemini',
        '.qwen', '.config/opencode', '.config/crush', '.config/amp', '.omp/agent', '.kimi-code', '.forge', '.copilot', '.junie/mcp', '.config/mimocode', '.grok',
        '.codewhale', '.kiro/settings', '.qoder', '.codebuddy', '.cline/data/settings', '.config/kilo', '.continue/mcpServers', '.openclaw', '.zeroclaw', '.config/void',
        '.config/nanocoder', 'Library/Preferences/nanocoder', 'Library/Application Support/Claude', '.config/Claude', '.hermes',
        'AppData/Roaming/devin', '.config/devin', 'AppData/Roaming/nanocoder', 'AppData/Roaming/void', 'AppData/Roaming/Claude', 'AppData/Local/hermes']) mkdirSync(at(dir), { recursive: true })
      return !must('preview', run('preview', client)).notices?.includes('location-variable')
    })
    expect(without.sort()).toEqual(quiet.sort())
  })
})

describe('撤回只收回这次写进去的原样', () => {
  it.each([['nanobot', '.nanobot/config.json', 'toolTimeout'], ['jetbrains-ai', '.junie/mcp/mcp.json', 'timeout'], ['cursor', '.cursor/mcp.json', 'env']] as const)(
    '%s：写入后用户删掉条目里的一项，撤回拒绝并保留用户的改动', (client, file, field) => {
      const path = put(at(...file.split('/'))), { run, write } = panel(), { undoToken } = write(client)
      const settings = JSON.parse(readFileSync(path, 'utf8'))
      const entry = (settings.mcpServers ?? settings.tools.mcpServers)['dsh-bridge']
      expect(entry).toHaveProperty(field)
      delete entry[field]
      const edited = JSON.stringify(settings, null, 2) + '\n'
      writeFileSync(path, edited)
      expect(run('undo', client, undoToken)).toMatchObject({ status: 'refused', code: 'undo-modified' })
      expect(readFileSync(path, 'utf8')).toBe(edited)
    })

  it('ZeroClaw：写入后用户关掉 [mcp]，条目本身没变，仍可撤回且不动开关', () => {
    const path = put(at('.zeroclaw', 'config.toml'), '[mcp]\nenabled = true\n'), { run, write } = panel(), { undoToken } = write('zeroclaw')
    writeFileSync(path, readFileSync(path, 'utf8').replace('enabled = true', 'enabled = false'))
    expect(run('undo', 'zeroclaw', undoToken)).toMatchObject({ status: 'undone' })
    expect(readFileSync(path, 'utf8')).toContain('enabled = false')
    expect(readFileSync(path, 'utf8')).not.toContain('dsh-bridge')
  })
})

describe('确认写入前重新算一遍', () => {
  it('连接器位置或环境变量在预览后变了就拒绝，文件不动；重新预览后写的是新内容', () => {
    const path = put(at('.gemini', 'settings.json')), { run, must, write } = panel()
    const changes = [
      () => { runtime = { ...runtime, connectorCliPath: join(root, 'later', 'dsh-bridge.mjs') } },
      () => { runtime = { ...runtime, connectorNodePath: join(root, 'later', 'node.exe') } },
      () => { runtime = { ...runtime, dshHome: join(root, 'later-dsh') } },
      () => { process.env.GEMINI_CLI_HOME = join(root, 'moved'); mkdirSync(join(root, 'moved', '.gemini'), { recursive: true }) },
    ]
    for (const change of changes) {
      const { token } = must('preview', run('preview', 'gemini-cli'))
      change()
      expect(run('write', 'gemini-cli', token)).toMatchObject({ status: 'refused', code: 'changed' })
      expect(readFileSync(path, 'utf8')).toBe('{}\n')
    }
    delete process.env.GEMINI_CLI_HOME
    write('gemini-cli')
    expect(readFileSync(path, 'utf8')).toContain(JSON.stringify(join(root, 'later', 'dsh-bridge.mjs')))
  })
})

describe('旧条目换新', () => {
  const old = () => ({ node: join(root, 'old', 'node.exe'), entry: join(root, 'old', 'dsh-bridge.mjs') })
  const server = (extra: string[] = []) => ['[mcp_servers.dsh-bridge]', `command = ${JSON.stringify(old().node)}`, `args = [${JSON.stringify(old().entry)}]`, ...extra]
  const limits = ['startup_timeout_sec = 15', 'tool_timeout_sec = 620']

  it('单行 env 是 Codex 早期版本写的；Grok 里的同样写法来自用户，按冲突拒绝', () => {
    const inline = server([`env = { DSH_HOME = ${JSON.stringify(join(root, 'dsh'))} }`])
    put(at('.codex', 'config.toml'), [...inline, ...limits, ''].join('\n'))
    // Grok entries have no timeouts, so this differs from a generated one only in how the variables are laid out.
    put(at('.grok', 'config.toml'), [...inline, ''].join('\n'))
    const { run } = panel()
    expect(run('preview', 'codex')).toMatchObject({ status: 'preview', mode: 'update' })
    expect(run('preview', 'grok-build')).toMatchObject({ status: 'refused', code: 'conflict' })
  })

  it('条目后面的注释提到 ELECTRON_RUN_AS_NODE 或 DSH_HOME，不影响换新，注释原样留下', () => {
    const note = '# ELECTRON_RUN_AS_NODE = "1" and DSH_HOME = "/x" were tried here'
    const toml = put(at('.codex', 'config.toml'), [...server(), ...limits, '[mcp_servers.dsh-bridge.env]', `DSH_HOME = ${JSON.stringify(join(root, 'dsh'))}`, '', note, ''].join('\n'))
    const yaml = put(join(hermesHome(), 'config.yaml'), ['mcp_servers:', '  dsh-bridge:', `    command: ${JSON.stringify(old().node)}`, '    args:',
      `      - ${JSON.stringify(old().entry)}`, '    timeout: 620', '    env:', `      DSH_HOME: ${JSON.stringify(join(root, 'dsh'))}`, note.replaceAll(' =', ':'), 'memory: true', ''].join('\n'))
    const { run, must, write } = panel()
    for (const [client, path] of [['codex', toml], ['hermes', yaml]] as const) {
      const { change } = must('preview', run('preview', client))
      expect(change, client).toEqual({
        previousEntry: old().entry, nextEntry: runtime.connectorCliPath, previousNode: old().node, nextNode: runtime.connectorNodePath,
      })
      write(client)
      expect(readFileSync(path, 'utf8')).toContain('were tried here')
      expect(readFileSync(path, 'utf8')).not.toContain(JSON.stringify(old().entry))
    }
  })
})

describe('撤回按钮和备份名找得回来', () => {
  it('写完再预览，返回同一份撤回凭证和备份名，并且真能撤回', () => {
    const path = put(at('.cursor', 'mcp.json'), '{ "keep": 1 }\n'), { run, write } = panel(), first = write('cursor')
    expect(first.backup).toMatch(/\.bak$/)
    expect(run('preview', 'cursor')).toEqual(first)
    expect(existsSync(join(dirname(path), first.backup!))).toBe(true)
    expect(run('undo', 'cursor', first.undoToken).status).toBe('undone')
    expect(readFileSync(path, 'utf8')).toBe('{ "keep": 1 }\n')
    expect(run('preview', 'cursor').status).toBe('preview')
  })

  it('别的会话、别的工具、改过的文件和重启后的宿主都拿不到这份凭证', () => {
    const path = put(at('.junie', 'mcp', 'mcp.json')), { run, write } = panel()
    write('junie-cli')
    expect(run('preview', 'junie-cli', undefined, 's2').status).toBe('already-configured')
    // Only the name that is not the CLI's own says whose file this is.
    expect(run('preview', 'jetbrains-ai')).toMatchObject({ status: 'already-configured', notices: ['junie-shared', 'location-variable'] })
    expect(panel().run('preview', 'junie-cli')).toMatchObject({ status: 'already-configured', notices: ['location-variable'] })
    writeFileSync(path, readFileSync(path, 'utf8') + '\n')
    expect(run('preview', 'junie-cli').status).toBe('already-configured')
    expect(basename(path)).toBe('mcp.json')
  })
})
