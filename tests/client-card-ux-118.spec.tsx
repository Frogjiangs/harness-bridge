// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { act, type ReactElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  CLIENT_CONNECT_CATALOG, MCP_CLIENTS, buildClientQuickCommand, type McpClient,
} from '../src/client-catalog.ts'
import { generateClientConfig } from '../src/client-config-gen.ts'
import { clientLocations } from '../src/client-locations.ts'
import { COMMON_CLIENTS, searchClients } from '../src/client-search.ts'
import { BridgePanel, type BridgeView } from '../src/client/BridgePanel.tsx'
import { resetUiLocaleForTest } from '../src/client/i18n.ts'
import { ClientConnectCard } from '../src/client/panel/ClientConnectCard.tsx'
import { liveView, mountRealDock } from './suites/first-run/harness.tsx'

const han = /\p{Script=Han}/u
const posix = '/opt/Bridge Tools/dsh-bridge.mjs'
const windows = 'C:\\Bridge Tools\\dsh-bridge.mjs'

describe('client search', () => {
  it('finds every client first by its own name, ID and aliases, in any case and spacing', () => {
    for (const { id, name, aliases } of CLIENT_CONNECT_CATALOG) {
      for (const term of [name, id, ...aliases]) {
        for (const query of [term, ` ${term.toUpperCase()} `, term.replaceAll('-', ' '), term.replaceAll('-', '')]) {
          expect(searchClients(query)?.[0], query).toBe(id)
        }
      }
    }
  })

  it('matches Chinese names and partial words without unrelated hits', () => {
    const cases: Record<string, string[]> = {
      赫尔墨斯: ['hermes'], 赫尔: ['hermes'], omp: ['oh-my-pi'], 'my pi': ['oh-my-pi'],
      claw: ['openclaw', 'zeroclaw', 'nanoclaw', 'picoclaw'], Ｃｌａｗ: ['openclaw', 'zeroclaw', 'nanoclaw', 'picoclaw'],
      龙虾: ['openclaw'], 千问: ['qwen-code'], 'claude code': ['claude-code'], 'vs code': ['vscode-copilot'],
      'copilot vscode': ['vscode-copilot'], pilot: ['copilot-cli', 'vscode-copilot'],
      aider: [], 不存在: [], constructor: [],
    }
    for (const [query, ids] of Object.entries(cases)) expect(searchClients(query), query).toEqual(ids)
    for (const query of ['', '  ', '--', '？', '.*']) expect(searchClients(query), query).toBeUndefined()
    // A name that starts with the query beats an alias that does.
    expect(searchClients('code')!.slice(0, 4)).toEqual(['codex', 'codewhale', 'claude-code', 'qwen-code'])
    expect(searchClients('c')!.slice(0, 6)).toEqual(['claude-code', 'codex', 'crush', 'command-code', 'codewhale', 'cursor'])
  })

  it('offers eight distinct common clients from the catalog', () => {
    expect(new Set(COMMON_CLIENTS).size).toBe(8)
    for (const id of COMMON_CLIENTS) expect(MCP_CLIENTS[id]).toBeTruthy()
  })
})

it('names eight known clients among the 55 previews and quotes only the connector path', () => {
  const ids = ['t3', 'claude-code', 'codex', 'cursor', 'windsurf', 'opencode', 'antigravity', 'generic'] as const
  expect(ids.map(id => MCP_CLIENTS[id])).toEqual([
    'T3 Code', 'Claude Code', 'Codex CLI', 'Cursor', 'Windsurf', 'OpenCode', 'Antigravity', 'Generic MCP',
  ])
  expect(Object.keys(MCP_CLIENTS)).toHaveLength(55)
  for (const id of Object.keys(MCP_CLIENTS) as McpClient[]) expect(buildClientQuickCommand(id)).toBe('node dsh-bridge.mjs init --client ' + id)
  expect(buildClientQuickCommand('cursor', { connectorCliPath: "C:\\A B\\O'Neil\\dsh-bridge.mjs", lang: 'en' }))
    .toBe("node 'C:\\A B\\O''Neil\\dsh-bridge.mjs' init --client cursor --lang en")
  expect(buildClientQuickCommand('generic', { connectorCliPath: "/a/b'c/bridge.mjs", lang: 'zh' }))
    .toBe("node '/a/b'\\''c/bridge.mjs' init --client generic --lang zh")
  for (const path of ['--key x', '/a\nx.mjs', '//server/x.mjs', 'C:\\a|b.mjs', '/tmp/other.txt']) {
    expect(buildClientQuickCommand('codex', { connectorCliPath: path })).toBe('')
  }
  expect(buildClientQuickCommand('codex --remembered' as McpClient)).toBe('')
})

it('the panel and init --list name the same 55 locations on both platforms and in both languages', () => {
  const defaults = {
    runtime: { command: '/opt/bin/node', runAsNode: false }, entryPath: posix, dshHome: '/data', customHome: false, windows: false,
  }
  for (const platform of ['win32', 'posix']) for (const lang of ['zh', 'en']) {
    const locations = clientLocations(platform === 'win32', (zh, en) => lang === 'en' ? en : zh)
    const rows = generateClientConfig(['--list', '--platform', platform, '--lang', lang], defaults)
      .split('\n').filter(line => line.startsWith('  ')).map(line => line.trim().split(' | '))
    expect(rows).toHaveLength(55)
    for (const [input, , , path] of rows) {
      const id = input!.split(' ')[0] as keyof typeof locations
      expect(path, id).toBe(locations[id].label)
      for (const file of locations[id].files) expect(path).toContain(file)
    }
  }
})

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
const cleanups: (() => void)[] = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
  document.body.replaceChildren()
  localStorage.clear()
  resetUiLocaleForTest()
  vi.restoreAllMocks()
})

function mount(element: ReactElement) {
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  const render = (next: ReactElement) => { act(() => root.render(next)) }
  cleanups.push(() => act(() => root.unmount()))
  render(element)
  return { host, render }
}

function card(props: { locale?: 'zh' | 'en'; connectorCliPath?: string } = {}) {
  const { host, render } = mount(<ClientConnectCard locale={props.locale ?? 'zh'} connectorCliPath={props.connectorCliPath ?? posix} />)
  const details = host.querySelector<HTMLDetailsElement>('[data-hb="client-connect"]')!
  const search = host.querySelector<HTMLInputElement>('[data-hb-client="search"]')!
  act(() => { details.open = true })
  return {
    host, render, details, search,
    group: () => host.querySelector<HTMLElement>('[data-hb-client="picks"]')!,
    picks: () => [...host.querySelectorAll<HTMLInputElement>('[data-hb-client="picks"] input')],
    checked: () => host.querySelector<HTMLInputElement>('[data-hb-client="picks"] input:checked')?.value,
    status: () => host.querySelector('[role="status"]')!.textContent,
    selected: () => host.querySelector('select')!.value,
    command: () => host.querySelector('pre')!.textContent,
    target: () => host.querySelector('[data-hb-client="target"]')!,
  }
}

function type(input: HTMLInputElement, value: string, isComposing = false) {
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value)
    input.dispatchEvent(new InputEvent('input', { bubbles: true, isComposing }))
  })
}
function choose(select: HTMLSelectElement, id: string) {
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!.call(select, id)
    select.dispatchEvent(new Event('change', { bubbles: true }))
  })
}
async function click(control: HTMLElement) {
  await act(async () => { control.click() })
}
function clipboard() {
  const writeText = vi.fn(async (_command: string) => {})
  const saved = Object.getOwnPropertyDescriptor(navigator, 'clipboard')
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
  cleanups.push(() => {
    if (saved) Object.defineProperty(navigator, 'clipboard', saved)
    else Reflect.deleteProperty(navigator, 'clipboard')
  })
  return writeText
}
function press(target: Element, key: string, init: KeyboardEventInit = {}) {
  const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init })
  act(() => { target.dispatchEvent(event) })
  return event
}

describe('setup card', () => {
  it('marks retired clients in search and the full list without disabling their previews', () => {
    for (const locale of ['zh', 'en'] as const) {
      const c = card({ locale })
      for (const id of ['iflow', 'roo-code']) {
        type(c.search, id)
        const pick = c.picks()[0]!
        const option = c.host.querySelector(`option[value="${id}"]`)!
        expect(option.textContent).toContain(locale === 'en' ? 'discontinued' : '已停运')
        expect(pick.labels![0]!.textContent).toBe(option.textContent)
        act(() => pick.click())
        expect(c.command()).toContain('--client ' + id)
      }
    }
  })

  it('filters as you type while the choice, the command and the full list stay put', () => {
    const c = card()
    expect(c.picks().map(p => p.value)).toEqual(COMMON_CLIENTS)
    expect(c.checked()).toBe('t3')
    expect(c.status()).toBe('常用工具')
    const before = c.command()
    for (const [query, ids] of Object.entries({
      赫尔墨斯: ['hermes'], omp: ['oh-my-pi'], claw: ['openclaw', 'zeroclaw', 'nanoclaw', 'picoclaw'],
    })) {
      type(c.search, query)
      expect(c.picks().map(p => p.value)).toEqual(ids)
      expect(c.status()).toBe(`找到 ${ids.length} 款`)
      expect(c.selected()).toBe('t3')
      expect(c.command()).toBe(before)
      expect(c.host.querySelectorAll('option')).toHaveLength(55)
    }
    act(() => c.picks()[0]!.click())
    expect(c.selected()).toBe('openclaw')
    expect(c.command()).toBe(`node '${posix}' init --client openclaw --lang zh`)
    type(c.search, '')
    expect(c.picks().map(p => p.value)).toEqual(COMMON_CLIENTS)
    expect(c.checked()).toBeUndefined()
    expect(c.selected()).toBe('openclaw')
  })

  it('says when nothing matches, keeps the choice and offers the generic entry', () => {
    const c = card()
    act(() => c.picks().find(p => p.value === 'cursor')!.click())
    type(c.search, 'aider $& <b>')
    expect(c.status()).toContain('没有找到“aider $& <b>”')
    expect(c.host.querySelector('b')).toBeNull()
    expect(c.picks().map(p => p.value)).toEqual(['generic'])
    expect(c.checked()).toBeUndefined()
    press(c.search, 'Enter')
    expect(c.selected()).toBe('cursor')
    act(() => c.picks()[0]!.click())
    expect(c.selected()).toBe('generic')
  })

  it('caps a broad search and says how many it left out', () => {
    const c = card()
    type(c.search, 'code')
    expect(c.picks()).toHaveLength(8)
    expect(c.status()).toBe(`找到 ${searchClients('code')!.length} 款，先显示前 8 款。继续输入可缩小范围。`)
  })

  it('works from the keyboard: Enter takes the first match, Down enters the group, Escape clears before closing', () => {
    const c = card()
    c.search.focus()
    type(c.search, 'omp')
    expect(press(c.search, 'Enter').defaultPrevented).toBe(true)
    expect(c.selected()).toBe('oh-my-pi')
    expect(document.activeElement).toBe(c.search)
    type(c.search, 'claw')
    press(c.search, 'ArrowDown')
    expect(document.activeElement).toBe(c.picks()[0])
    expect(c.selected()).toBe('oh-my-pi')
    expect(new Set(c.picks().map(p => p.name)).size).toBe(1)
    c.search.focus()
    press(c.search, 'Escape')
    expect(c.search.value).toBe('')
    expect(c.details.open).toBe(true)
    press(c.search, 'Escape')
    expect(c.details.open).toBe(false)
    expect(document.activeElement).toBe(c.details.querySelector('summary'))
    expect(c.selected()).toBe('oh-my-pi')
  })

  it('waits for the input method to finish before searching', () => {
    const c = card()
    type(c.search, "he'er", true)
    expect(c.search.value).toBe("he'er")
    expect(c.status()).toBe('常用工具')
    press(c.search, 'Enter', { isComposing: true })
    press(c.search, 'Escape', { isComposing: true })
    expect(c.search.value).toBe("he'er")
    expect(c.details.open).toBe(true)
    expect(c.selected()).toBe('t3')
    type(c.search, '赫尔墨斯', true)
    act(() => { c.search.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '赫尔墨斯' })) })
    expect(c.picks().map(p => p.value)).toEqual(['hermes'])
  })

  it('shows the format and the location for the system the connector is on', () => {
    const places = (c: ReturnType<typeof card>) => [...c.target().querySelectorAll('.hb-id')].map(p => p.textContent)
    const choose = (c: ReturnType<typeof card>, query: string) => { type(c.search, query); press(c.search, 'Enter') }
    const mac = card({ connectorCliPath: posix })
    choose(mac, '赫尔墨斯')
    expect(places(mac)).toEqual(['~/.hermes/config.yaml'])
    expect(mac.target().textContent).toContain('YAML mcp_servers')
    expect(mac.host.textContent).toContain('~ 是你的用户文件夹。')
    // One place where the path tells the system, both where it does not.
    for (const [connectorCliPath, folders] of [
      ['/Users/u/.dsh/dsh-bridge.mjs', ['~/Library/Application Support']], ['/home/u/.dsh/dsh-bridge.mjs', ['~/.config']],
      [posix, ['~/.config', '~/Library/Application Support']],
    ] as const) {
      const shown = card({ connectorCliPath })
      choose(shown, 'claude desktop')
      expect(places(shown), connectorCliPath).toEqual(folders.map(folder => folder + '/Claude/claude_desktop_config.json'))
    }
    choose(mac, 'omp')
    expect(places(mac)).toEqual(['~/.omp/agent/mcp.json', '.omp/mcp.json'])
    expect(mac.host.textContent).toContain('选一处即可')
    expect(mac.host.textContent).toContain('项目文件夹')
    const win = card({ connectorCliPath: windows })
    // Only the first folder that exists is read, so "use any one" would send people to a dead file.
    for (const query of ['claude desktop', 'void', 'forgecode']) {
      choose(win, query)
      expect(places(win).length, query).toBeGreaterThan(1)
      expect(win.host.textContent, query).toContain('用第一个已经存在的文件夹')
      expect(win.host.textContent, query).not.toContain('选一处即可')
    }
    choose(win, 'hermes')
    expect(places(win)).toEqual(['%LOCALAPPDATA%\\hermes\\config.yaml'])
    choose(win, 'claude desktop')
    expect(places(win)).toEqual([
      '%LOCALAPPDATA%\\Claude-Data\\claude_pzs8sxrjxfjjc\\claude_desktop_config.json',
      '%LOCALAPPDATA%\\Packages\\Claude_pzs8sxrjxfjjc\\LocalCache\\Roaming\\Claude\\claude_desktop_config.json',
      '%APPDATA%\\Claude\\claude_desktop_config.json',
    ])
    expect(win.host.textContent).not.toContain('用户文件夹')
    choose(win, 'codex')
    expect(places(win)).toEqual(['$CODEX_HOME/config.toml'])
    expect(win.host.textContent).toContain('~/.codex 文件夹里的 config.toml')
    expect(win.host.textContent).toContain('%USERPROFILE%')
  })

  it('keeps the Continue IDE caption with its path and the CLI on a separate line', () => {
    for (const locale of ['zh', 'en'] as const) {
      const c = card({ locale })
      type(c.search, 'continue')
      press(c.search, 'Enter')
      const lines = [...c.target().querySelectorAll('.hb-id')].map(p => p.textContent)
      expect(lines).toHaveLength(3)
      expect(lines[0]).toContain(locale === 'en' ? '(VS Code/JetBrains, Agent Mode)' : '（VS Code、JetBrains，Agent Mode）')
      expect(lines[0]).toContain('.continue/mcpServers/dsh-bridge.json')
      expect(lines[1]).toBe('~/.continue/mcpServers/dsh-bridge.json')
      expect(lines[2]).toContain('Continue CLI (cn) · ~/.continue/config.yaml')
    }
  })

  it('stays fully English for all 55 clients and names its controls', () => {
    const c = card({ locale: 'en', connectorCliPath: windows })
    const select = c.host.querySelector('select')!
    for (const { id } of CLIENT_CONNECT_CATALOG) {
      choose(select, id)
      expect(c.command()).toContain(`--client ${id} --lang en`)
      expect(c.host.innerHTML, id).not.toMatch(han)
    }
    for (const query of ['claw', 'code', 'nothing like this']) {
      type(c.search, query)
      expect(c.host.innerHTML, query).not.toMatch(han)
    }
    expect(c.search.labels![0]!.textContent).toBe('Search coding tools')
    expect(select.labels![0]!.textContent).toContain('Choose from all 55')
    const [list, ...more] = c.group().querySelectorAll('[role="radiogroup"]')
    expect(more).toEqual([])
    expect(document.getElementById(list!.getAttribute('aria-labelledby')!)!.textContent).toContain('No match')
    expect(document.getElementById(c.search.getAttribute('aria-controls')!)).toBe(c.group())
  })

  it('groups the full list, switches previews and copies the command for the selected client only', async () => {
    const writeText = clipboard()
    const { host } = mount(<ClientConnectCard locale="en" connectorCliPath="/kit/dsh-bridge.mjs" connectorNodePath="/kit/node" />)
    await click(host.querySelector('summary')!)
    const groups = [...host.querySelectorAll('optgroup')]
    expect(groups.map(g => g.label)).toEqual(['Terminal agents', 'AI IDEs', 'IDE extensions', 'Orchestrators, desktop and general tools'])
    expect(groups.map(g => g.children.length)).toEqual([29, 8, 8, 10])
    expect([...host.querySelectorAll('option')].map(o => o.value)).toEqual(Object.keys(MCP_CLIENTS))
    const select = host.querySelector('select')!
    expect(select.value).toBe('t3')
    for (const id of ['goose', 'hermes', 'pi', 'oh-my-pi', 'qoder', 'mcphub-nvim', 'claude-desktop', 'picoclaw']) {
      choose(select, id)
      expect(host.querySelector('pre')?.textContent).toBe("'/kit/node' '/kit/dsh-bridge.mjs' init --client " + id + ' --lang en')
    }
    choose(select, 'claude-code')
    expect(host.innerHTML).not.toMatch(han)
    expect(writeText).not.toHaveBeenCalled()
    await click([...host.querySelectorAll('button')].find(b => b.textContent === 'Copy')!)
    expect(writeText).toHaveBeenCalledWith("'/kit/node' '/kit/dsh-bridge.mjs' init --client claude-code --lang en")
    expect(host.textContent).toContain('Setup command copied.')
  })

  it('opens the real dock with setup alone and copies only the selected local command', async () => {
    const writeText = clipboard()
    const dock = await mountRealDock({
      sessionId: 'local', respond: async sessionId => ({ ok: true, value: liveView({ sessionId, connectorCliPath: posix }) }),
    })
    try {
      await dock.openModal()
      const details = dock.dialog().querySelector<HTMLDetailsElement>('[data-hb="client-connect"]')!
      expect(details.open).toBe(false)
      await click(details.querySelector('summary')!)
      expect(details.open).toBe(true)
      for (const id of ['hermes', 'pi', 'oh-my-pi', 'openclaw', 'claude-code', 'codex', 'cursor']) {
        choose(details.querySelector('select')!, id)
        await click(details.querySelector('button')!)
        expect(writeText).toHaveBeenLastCalledWith(`node '${posix}' init --client ${id} --lang zh`)
      }
      expect(dock.calls.every(c => c.action.kind === 'read')).toBe(true)
    } finally { await dock.dispose() }
  })

  it('leaves the rest of the panel alone when it appears', () => {
    const view: BridgeView = {
      sessionId: 'test', available: true, enabled: false, busy: false, model: 'demo', provider: 'demo',
      alias: '', connected: false, allowSend: false, jobs: [],
    }
    const props = { view, close: vi.fn(), send: vi.fn(async () => view) }
    const { host, render } = mount(<BridgePanel {...props} connectorCliPath="/a/test.mjs" />)
    const anchors = () => [...host.querySelectorAll('[data-hb]')].map(el => el.getAttribute('data-hb'))
    const before = anchors()
    expect(before).not.toContain('client-connect')
    render(<BridgePanel {...props} connectorCliPath="/opt/dsh-bridge.mjs" />)
    expect(anchors()).toContain('client-connect')
    expect(anchors().filter(name => name !== 'client-connect')).toEqual(before)
    expect(props.send).not.toHaveBeenCalled()
  })

  it('never takes focus by itself, survives a poll and sends the host nothing', () => {
    const view: BridgeView = {
      sessionId: 'test', available: true, enabled: false, busy: false, model: 'demo', provider: 'demo',
      alias: '', connected: false, allowSend: false, jobs: [],
    }
    const send = vi.fn(async () => view)
    const outside = document.createElement('input')
    document.body.append(outside)
    outside.focus()
    const { host, render } = mount(<BridgePanel view={view} close={vi.fn()} send={send} connectorCliPath={posix} />)
    const details = host.querySelector<HTMLDetailsElement>('[data-hb="client-connect"]')!
    expect(details.open).toBe(false)
    expect(details.contains(document.activeElement)).toBe(false)
    act(() => { details.open = true })
    expect(details.contains(document.activeElement)).toBe(false)
    const search = details.querySelector<HTMLInputElement>('[data-hb-client="search"]')!
    type(search, 'omp')
    press(search, 'Enter')
    // A poll re-renders the panel. The search and the choice survive it.
    render(<BridgePanel view={{ ...view }} close={vi.fn()} send={send} connectorCliPath={posix} />)
    expect(search.isConnected).toBe(true)
    expect(search.value).toBe('omp')
    expect(details.querySelector('select')!.value).toBe('oh-my-pi')
    expect(send).not.toHaveBeenCalled()
  })
})

it('the pick grid can shrink to 360px: flexible columns, wrapping names and a full-width search', () => {
  const css = readFileSync(resolve(process.cwd(), 'src/client/bridge.css'), 'utf8')
  const rule = (selector: string) => css.split(selector + ' {')[1]?.split('}')[0] ?? ''
  expect(rule('.hb-client-picks')).toMatch(/repeat\(auto-fill, minmax\(min\(100%, 8\.5rem\), 1fr\)\)/)
  expect(rule('.hb-client-pick')).toMatch(/min-inline-size: 0;/)
  expect(rule('.hb-client-pick > span')).toMatch(/min-inline-size: 0;[\s\S]*overflow-wrap: anywhere;/)
  expect(rule('.hb-client-search')).toMatch(/max-inline-size: none;/)
  expect(rule('.hb-client-status')).toMatch(/overflow-wrap: anywhere;/)
})
