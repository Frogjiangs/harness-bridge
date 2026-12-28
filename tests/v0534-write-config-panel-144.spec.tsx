// @vitest-environment jsdom
/**
 * WORK-144 · v0.5.34: Panel UI tests for one-click config write (preview -> write -> undo),
 * old-path upgrade ("把旧路径换成新路径" / "更新配置"), refusal fallback to command,
 * both entries (ClientConnectCard & EnrollProfile), beginner guidance, and legacy/not-ready hiding.
 */
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { BridgePanel, type BridgeView, type PanelAction } from '../src/client/BridgePanel.tsx'
import { resetUiLocaleForTest, setUiLocale } from '../src/client/i18n.ts'
import {
  CLIENT_CONFIG_ERROR_CODES,
  CLIENT_CONFIG_NOTICES,
  type ClientConfigChange,
  type ClientConfigErrorCode,
  type ClientConfigNotice,
} from '../src/client-write-support.ts'
import type { ClientConfigResult } from '../src/client/remote.ts'
import { executionSeconds } from '../src/client-config-gen.ts'
import { T0, buttonNamed, enabledLiveView, press, textOf } from './suites/first-run/harness.tsx'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const SID = 'panel-144'
const CLI = '/opt/dsh/connector/current/dsh-bridge.mjs'
const NODE = '/opt/dsh/runtime/bin/node'
const HAN = /[\u4e00-\u9fff]/u
const cleanups: (() => void)[] = []

function textWithoutLangToggle(root: ParentNode): string {
  const clone = root.cloneNode(true) as HTMLElement
  for (const btn of clone.querySelectorAll('[data-hb="lang-toggle"]')) btn.remove()
  return textOf(clone)
}

function mountPanel(
  initial: BridgeView,
  opts: {
    connectorCliPath?: string
    connectorNodePath?: string
    onAction?: (action: PanelAction) => Promise<BridgeView | void>
  } = {},
) {
  let current = initial
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  const send = vi.fn(async (action: PanelAction) => {
    const next = (await opts.onAction?.(action)) ?? current
    current = next
    act(() => root.render(
      <BridgePanel view={current} send={send} close={vi.fn()}
        connectorCliPath={opts.connectorCliPath} connectorNodePath={opts.connectorNodePath} />,
    ))
    return current
  })
  act(() => root.render(
    <BridgePanel view={current} send={send} close={vi.fn()}
      connectorCliPath={opts.connectorCliPath} connectorNodePath={opts.connectorNodePath} />,
  ))
  const dispose = () => {
    act(() => root.unmount())
    host.remove()
  }
  cleanups.push(dispose)
  return { host, send, dispose }
}

beforeEach(() => {
  resetUiLocaleForTest()
  localStorage.setItem('harness-bridge:parallel-intro-0219', '1')
  vi.spyOn(Date, 'now').mockReturnValue(T0)
})

afterEach(() => {
  for (const fn of cleanups.splice(0)) fn()
  document.body.replaceChildren()
  resetUiLocaleForTest()
  localStorage.clear()
  vi.restoreAllMocks()
})

describe('1. 新手指引（做法 8）', () => {
  it('刚启用未配对时提示「工具还没装过桥接？先在下面的「连接其他编程工具」里添加。」且英文自然无汉字', () => {
    for (const locale of ['zh', 'en'] as const) {
      setUiLocale(locale)
      const { host, dispose } = mountPanel(enabledLiveView({ sessionId: SID, connected: false, canWriteConfig: true }), {
        connectorCliPath: CLI, connectorNodePath: NODE,
      })
      const conn = textOf(host.querySelector('.hb-connection-section')!)
      if (locale === 'zh') {
        expect(conn).toContain('工具还没装过桥接？先在下面的「连接其他编程工具」里添加。')
      } else {
        expect(conn).toContain('Connect another coding tool')
        expect(textWithoutLangToggle(host)).not.toMatch(HAN)
      }
      dispose()
    }
  })
})

describe('2. 入口 1（连接其他编程工具）与入口 2（已授权工具自己那一行）：预览 → 写入 → 撤回 & 旧路径更新', () => {
  it('连接其他编程工具中选 Cursor 走完 预览 → 写入 → 撤回；选 claude-code / t3 保持命令方式', async () => {
    for (const locale of ['zh', 'en'] as const) {
      setUiLocale(locale)
      const base = enabledLiveView({ sessionId: SID, connected: false, canWriteConfig: true })
      const previewRes: ClientConfigResult = {
        status: 'preview', client: 'cursor', mode: 'add', path: '/home/u/.cursor/mcp.json',
        fileExists: true, snippet: '{"mcpServers":{"dsh-bridge":{"command":"/opt/dsh/runtime/bin/node"}}}',
        token: 'p'.repeat(22),
      }
      const writtenRes: ClientConfigResult = {
        status: 'written', client: 'cursor', mode: 'add', path: '/home/u/.cursor/mcp.json',
        backup: 'mcp.json.dsh-bridge-1234.bak', undoToken: 'u'.repeat(22),
      }
      const undoneRes: ClientConfigResult = {
        status: 'undone', client: 'cursor', mode: 'add', path: '/home/u/.cursor/mcp.json',
      }
      const sent: PanelAction[] = []
      const { host, dispose } = mountPanel(base, {
        connectorCliPath: CLI, connectorNodePath: NODE,
        async onAction(action) {
          sent.push(action)
          if (action.kind !== 'client-config') return base
          if (action.op === 'preview') return { ...base, clientConfig: previewRes }
          if (action.op === 'write') return { ...base, clientConfig: writtenRes }
          return { ...base, clientConfig: undoneRes }
        },
      })
      const card = host.querySelector<HTMLDetailsElement>('[data-hb="client-connect"]')!
      act(() => { card.open = true })

      // Default t3 -> command-only, no write button
      expect(card.querySelector('[data-hb-config="preview"]')).toBeNull()

      // Switch to claude-code -> still command-only
      act(() => { card.querySelector<HTMLInputElement>('input[value="claude-code"]')!.click() })
      expect(card.querySelector('[data-hb-config="preview"]')).toBeNull()

      // Switch to cursor -> write button appears
      act(() => { card.querySelector<HTMLInputElement>('input[value="cursor"]')!.click() })
      const writeBtn = card.querySelector<HTMLButtonElement>('[data-hb-config="preview"]')!
      expect(writeBtn).not.toBeNull()

      // 1) Preview
      await press(writeBtn)
      expect(sent.at(-1)).toEqual({ kind: 'client-config', op: 'preview', client: 'cursor' })
      expect(textOf(card)).toContain('/home/u/.cursor/mcp.json')
      expect(textOf(card)).toContain('dsh-bridge')
      if (locale === 'en') expect(textWithoutLangToggle(host)).not.toMatch(HAN)

      // 2) Confirm write
      await press(card.querySelector<HTMLButtonElement>('[data-hb-config="confirm"]')!)
      expect(sent.at(-1)).toEqual({ kind: 'client-config', op: 'write', client: 'cursor', token: 'p'.repeat(22) })
      expect(textOf(card)).toContain('mcp.json.dsh-bridge-1234.bak')
      expect(textOf(card)).toContain('bridge_health')
      if (locale === 'en') expect(textWithoutLangToggle(host)).not.toMatch(HAN)

      // 3) Undo
      await press(card.querySelector<HTMLButtonElement>('[data-hb-config="undo"]')!)
      expect(sent.at(-1)).toEqual({ kind: 'client-config', op: 'undo', client: 'cursor', token: 'u'.repeat(22) })
      if (locale === 'zh') expect(textOf(card)).toContain('已撤回')
      else expect(textWithoutLangToggle(host)).not.toMatch(HAN)
      dispose()
    }
  })

  it('旧路径条目预览显示「把旧路径换成新路径」、改前改后路径和「更新配置」按钮；已经配置好时直接提示', async () => {
    setUiLocale('zh')
    const base = enabledLiveView({ sessionId: SID, connected: false, canWriteConfig: true })
    let mode: 'update' | 'already' = 'update', undos = 0
    let change: ClientConfigChange = { previousEntry: '/old/dsh-bridge.mjs', nextEntry: CLI, previousNode: '/old/node', nextNode: NODE }
    const { host } = mountPanel(base, {
      connectorCliPath: CLI, connectorNodePath: NODE,
      async onAction(action) {
        if (action.kind !== 'client-config') return base
        if (mode === 'already') {
          return { ...base, clientConfig: { status: 'already-configured', client: 'codex', path: '/home/u/.codex/config.toml' } }
        }
        if (action.op === 'preview') {
          return {
            ...base,
            clientConfig: {
              status: 'preview', client: 'codex', mode: 'update', path: '/home/u/.codex/config.toml',
              fileExists: true, snippet: '[mcp_servers.dsh-bridge]\ncommand = "/opt/dsh/runtime/bin/node"',
              token: 'q'.repeat(22),
              change,
            },
          }
        }
        if (action.op === 'undo') {
          return {
            ...base,
            clientConfig: undos++ ? { status: 'undone', client: 'codex', mode: 'update', path: '/home/u/.codex/config.toml' }
              : { status: 'refused', client: 'codex', op: 'undo', code: 'undo-modified' },
          }
        }
        return {
          ...base,
          clientConfig: { status: 'written', client: 'codex', mode: 'update', path: '/home/u/.codex/config.toml', backup: 'config.toml.dsh-bridge-1.bak', undoToken: 'r'.repeat(22) },
        }
      },
    })
    const card = host.querySelector<HTMLDetailsElement>('[data-hb="client-connect"]')!
    act(() => { card.open = true })
    act(() => { card.querySelector<HTMLInputElement>('input[value="codex"]')!.click() })

    await press(card.querySelector<HTMLButtonElement>('[data-hb-config="preview"]')!)
    expect(textOf(card)).toContain('把旧路径换成新路径')
    expect(textOf(card)).toContain('/old/dsh-bridge.mjs')
    expect(textOf(card)).toContain(CLI)
    expect(textOf(card.querySelector('[data-hb-config="confirm"]')!)).toBe('更新配置')

    // Check English too
    act(() => setUiLocale('en'))
    expect(textWithoutLangToggle(host)).not.toMatch(HAN)
    act(() => setUiLocale('zh'))

    // Only DSH_HOME moved, and the new entry no longer needs one.
    change = { previousEntry: CLI, nextEntry: CLI, previousDshHome: '/old/dsh', nextDshHome: '' }
    await press(card.querySelector<HTMLButtonElement>('[data-hb-config="cancel"]')!)
    await press(card.querySelector<HTMLButtonElement>('[data-hb-config="preview"]')!)
    expect([...card.querySelectorAll('[data-hb-config="preview-box"] dd > div')].map(textOf)).toEqual(['DSH_HOME: /old/dsh', 'DSH_HOME: —'])

    // The connector, Node and DSH_HOME each show up when they changed, and only then.
    const moved: ClientConfigChange = { previousEntry: '/old/dsh-bridge.mjs', nextEntry: CLI }
    const node = { previousNode: '/old/node', nextNode: NODE }, home = { previousDshHome: '/old/dsh', nextDshHome: '/new/dsh' }
    for (const [next, before, after] of [
      [{ ...moved, ...home }, ['/old/dsh-bridge.mjs', 'DSH_HOME: /old/dsh'], [CLI, 'DSH_HOME: /new/dsh']],
      [{ ...moved, ...node, ...home }, ['/old/dsh-bridge.mjs', 'Node: /old/node', 'DSH_HOME: /old/dsh'], [CLI, `Node: ${NODE}`, 'DSH_HOME: /new/dsh']],
      [{ previousEntry: CLI, nextEntry: CLI, ...node, ...home }, ['Node: /old/node', 'DSH_HOME: /old/dsh'], [`Node: ${NODE}`, 'DSH_HOME: /new/dsh']],
      [{ previousEntry: CLI, nextEntry: CLI }, [CLI], [CLI]],
    ] as [ClientConfigChange, string[], string[]][]) {
      change = next
      await press(card.querySelector<HTMLButtonElement>('[data-hb-config="cancel"]')!)
      await press(card.querySelector<HTMLButtonElement>('[data-hb-config="preview"]')!)
      expect([...card.querySelectorAll('[data-hb-config="preview-box"] dd > div')].map(textOf)).toEqual([...before, ...after])
    }

    // A failed undo keeps the written file on screen, and its reason follows the panel language.
    await press(card.querySelector<HTMLButtonElement>('[data-hb-config="confirm"]')!)
    await press(card.querySelector<HTMLButtonElement>('[data-hb-config="undo"]')!)
    expect(textOf(card.querySelector('[data-hb-config="written-box"]')!)).toContain('config.toml.dsh-bridge-1.bak')
    expect(textOf(card.querySelector('[role="alert"]')!)).toContain('撤回可能丢掉这些改动')
    act(() => setUiLocale('en'))
    expect(textWithoutLangToggle(card)).not.toMatch(HAN)
    act(() => setUiLocale('zh'))
    await press(card.querySelector<HTMLButtonElement>('[data-hb-config="undo"]')!)
    expect(textOf(card)).toContain('已恢复成原来的旧条目')
    await press(card.querySelector<HTMLButtonElement>('[data-hb-config="preview"]')!)

    // Already configured
    mode = 'already'
    await press(card.querySelector<HTMLButtonElement>('[data-hb-config="cancel"]')!)
    await press(card.querySelector<HTMLButtonElement>('[data-hb-config="preview"]')!)
    expect(textOf(card)).toContain('已经配置好')
  })

  it('授权后在工具自己那一行带 profile 写入；未知工具名与 claude-code 保持命令方式；拒绝时说清原因并退回命令', async () => {
    setUiLocale('zh')
    const base = enabledLiveView({
      sessionId: SID, canEnrollProfile: true, canWriteConfig: true,
      rememberedProfiles: [
        { profile: 'cursor', version: 'v'.repeat(22), sessionId: SID, write: false, connected: false },
        { profile: 'my-tool', version: 'w'.repeat(22), sessionId: SID, write: false, connected: false },
        { profile: 'claude-code', version: 'x'.repeat(22), sessionId: SID, write: false, connected: false },
      ],
    })
    const sent: PanelAction[] = []
    const { host } = mountPanel(base, {
      connectorCliPath: CLI, connectorNodePath: NODE,
      async onAction(action) {
        sent.push(action)
        return {
          ...base,
          clientConfig: { status: 'refused', client: 'cursor', profile: 'cursor', op: 'preview', code: 'missing-dir', path: 'C:\\Users\\dev\\.cursor' },
        }
      },
    })
    // Each tool's setup is on its own row.
    const setupOf = (name: string) => {
      const setup = host.querySelector<HTMLDetailsElement>(`[data-hb-tool="${name}"] .hb-tool-setup`)!
      act(() => { setup.open = true })
      return setup
    }

    // Unknown tool name -> command-only, no write button
    const own = setupOf('my-tool')
    expect(own.querySelector('[data-hb-config="preview"]')).toBeNull()
    expect(own.querySelector('pre')?.textContent).toContain('--profile my-tool')

    // claude-code -> command-only
    const claude = setupOf('claude-code')
    expect(claude.querySelector('[data-hb-config="preview"]')).toBeNull()
    expect(claude.querySelector('pre')?.textContent).toContain('--client claude-code')

    // cursor -> has write button, passes profile: 'cursor', missing-dir shows exact message + fallback command
    const enroll = setupOf('cursor')
    const btn = enroll.querySelector<HTMLButtonElement>('[data-hb-config="preview"]')!
    expect(btn).not.toBeNull()
    await press(btn)
    expect(sent.at(-1)).toEqual({ kind: 'client-config', op: 'preview', client: 'cursor', profile: 'cursor' })
    expect(textOf(enroll)).toContain('没找到 Cursor 的配置文件夹。请先安装并打开一次 Cursor，再试。')
    const missing = () => [...enroll.querySelectorAll('[data-hb-config="blocked-box"] dl > *')].map(el => el.textContent)
    expect(missing()).toEqual(['找不到的文件夹', 'C:\\Users\\dev\\.cursor'])
    act(() => { setUiLocale('en') })
    expect(missing()).toEqual(['Missing folder', 'C:\\Users\\dev\\.cursor'])
    expect(enroll.querySelector('pre')?.textContent).toContain('init --client cursor --remembered')
  })

  it('授权后的提示叫人点「写入配置」：写完就收起；列出来的不算进「另有 N 个」', async () => {
    const CURSOR = { profile: 'cursor', version: 'v'.repeat(22), sessionId: SID, write: false, connected: false }
    const base = enabledLiveView({ sessionId: SID, connected: false, canWriteConfig: true, canEnrollProfile: true, rememberedProfiles: [] })
    const saved = { ...base, rememberedProfiles: [CURSOR], profileCount: 3 } as unknown as BridgeView
    const at = { client: 'cursor', mode: 'add', path: '/home/u/.cursor/mcp.json' } as const
    const { host } = mountPanel(base, {
      connectorCliPath: CLI, connectorNodePath: NODE,
      async onAction(action) {
        if (action.kind === 'enroll-profile') return saved
        if (action.kind !== 'client-config') return undefined
        const clientConfig: ClientConfigResult = action.op === 'preview'
          ? { status: 'preview', ...at, fileExists: true, snippet: '{}', token: 'p'.repeat(22) } : { status: 'written', ...at, undoToken: 'u'.repeat(22) }
        return { ...saved, clientConfig, rememberedProfiles: [{ ...CURSOR, connected: action.op === 'write' }] } as unknown as BridgeView
      },
    })
    const press = (selector: string) => act(async () => { host.querySelector<HTMLButtonElement>(selector)!.click(); await Promise.resolve() })
    act(() => { host.querySelector<HTMLDetailsElement>('details.hb-enroll')!.open = true })
    await act(async () => { [...host.querySelectorAll<HTMLButtonElement>('.hb-enroll .hb-quick-row button')].find(b => textOf(b).includes('cursor'))!.click() })
    await press('.hb-enroll .hb-btn--primary')
    expect(textOf(host)).toContain('下一步：在「设置 cursor」里点「写入配置」')
    expect(host.querySelector<HTMLDetailsElement>('[data-hb-tool="cursor"] .hb-tool-setup')!.open).toBe(true)
    // cursor has a row of its own, which says whether it is connected. The other two do not.
    expect(textOf(host)).toContain('另有 2 个客户端可连接本会话。')
    await press('.hb-tool-setup [data-hb-config="preview"]')
    expect(textOf(host)).toContain('下一步：在「设置 cursor」里点「写入配置」')
    await press('.hb-tool-setup [data-hb-config="confirm"]')
    expect(textOf(host)).toContain('已写入配置。')
    expect(textOf(host)).not.toContain('下一步：在「设置 cursor」里点「写入配置」')
    expect(textOf(host)).toContain('另有 2 个客户端可连接本会话。')
  })

  it('连接器/Node 未就绪或旧宿主无 canWriteConfig 时不显示写入按钮且不报错', () => {
    setUiLocale('zh')
    for (const [view, cli, node] of [
      [enabledLiveView({ sessionId: SID }), CLI, NODE], // old host (no canWriteConfig)
      [enabledLiveView({ sessionId: SID, canWriteConfig: true }), CLI, undefined], // Node not ready
      [enabledLiveView({ sessionId: SID, canWriteConfig: true }), undefined, NODE], // Connector not ready
    ] as const) {
      const { host, dispose } = mountPanel(view, { connectorCliPath: cli, connectorNodePath: node })
      const card = host.querySelector<HTMLDetailsElement>('[data-hb="client-connect"]')
      if (card) {
        act(() => { card.open = true })
        act(() => { card.querySelector<HTMLInputElement>('input[value="cursor"]')!.click() })
        expect(card.querySelector('[data-hb-config="preview"]')).toBeNull()
      }
      dispose()
    }
  })

  it('全部 21 种拒绝码、6 种附加提示和新建文件撤回在中英文下均清晰显示且英文零汉字残留', async () => {
    const base = enabledLiveView({ sessionId: SID, connected: false, canWriteConfig: true })
    let nextResult: ClientConfigResult = {
      status: 'preview', client: 'cursor', mode: 'add', path: '/home/u/.cursor/mcp.json',
      fileExists: false, snippet: '{}', token: 'a'.repeat(22),
      notices: [...CLIENT_CONFIG_NOTICES] as ClientConfigNotice[],
    }
    const { host } = mountPanel(base, {
      connectorCliPath: CLI, connectorNodePath: NODE,
      async onAction(action) {
        if (action.kind !== 'client-config') return base
        return { ...base, clientConfig: nextResult }
      },
    })
    const card = host.querySelector<HTMLDetailsElement>('[data-hb="client-connect"]')!
    act(() => { card.open = true })
    act(() => { card.querySelector<HTMLInputElement>('input[value="cursor"]')!.click() })

    // 1) All 6 notices in ZH & EN
    await press(card.querySelector<HTMLButtonElement>('[data-hb-config="preview"]')!)
    act(() => setUiLocale('en'))
    expect(textWithoutLangToggle(card)).not.toMatch(HAN)
    expect(textOf(card)).toContain('ZeroClaw')
    expect(textOf(card)).toContain('junie-cli')
    expect(textOf(card)).toContain('If the configuration file has no [mcp] section yet, enabled = true is written with the entry')
    expect(textOf(card)).toContain('If you use an environment variable to change where Cursor keeps its settings, check the path above.')
    act(() => setUiLocale('zh'))
    expect(textOf(card)).toContain('原来没有 [mcp] 段时，会一并写入 enabled = true')
    expect(textOf(card)).toContain('如果你用环境变量改过 Cursor 的配置位置，请核对上面的路径。')

    // 2) Newly created file written -> undone (removedFile: true) in ZH & EN
    nextResult = { status: 'written', client: 'cursor', mode: 'add', path: '/home/u/.cursor/mcp.json', undoToken: 'b'.repeat(22) }
    await press(card.querySelector<HTMLButtonElement>('[data-hb-config="confirm"]')!)
    nextResult = { status: 'undone', client: 'cursor', mode: 'add', path: '/home/u/.cursor/mcp.json', removedFile: true }
    await press(card.querySelector<HTMLButtonElement>('[data-hb-config="undo"]')!)
    expect(textOf(card)).toContain('刚新建的配置文件已删除')
    act(() => setUiLocale('en'))
    expect(textWithoutLangToggle(card)).not.toMatch(HAN)
    expect(textOf(card)).toContain('newly created config file has been removed')

    // 3) All 21 refusal error codes in ZH & EN
    for (const code of CLIENT_CONFIG_ERROR_CODES as ReadonlySet<ClientConfigErrorCode>) {
      nextResult = { status: 'refused', client: 'cursor', op: 'preview', code, ...(code === 'moved' ? { by: 'KIRO_HOME' } : {}) }
      await press(card.querySelector<HTMLButtonElement>('[data-hb-config="preview"]')!)
      const box = card.querySelector<HTMLElement>('[data-hb-config="blocked-box"]')!
      expect(box, code).not.toBeNull()
      act(() => setUiLocale('en'))
      expect(textWithoutLangToggle(card), `EN leak for ${code}`).not.toMatch(HAN)
      expect(textOf(box).length, `empty EN for ${code}`).toBeGreaterThan(20)
      act(() => setUiLocale('zh'))
      expect(textOf(box), `missing ZH for ${code}`).toMatch(HAN)
      if (code === 'moved') expect(textOf(box)).toContain('被环境变量 KIRO_HOME 改到了别处')
      if (code === 'moved') expect(textOf(box)).toContain('--config <配置文件路径> --write')
      if (code === 'changed') expect(textOf(box)).toContain('配置文件、文件位置或要写的内容有变化')
      // The value the user is told to type must be the one the bridge accepts.
      if (code === 'junie-timeout') expect(textOf(box)).toContain(`"timeout": ${executionSeconds * 1000}`)
    }
    nextResult = { status: 'refused', client: 'cursor', op: 'preview', code: 'moved', by: 'active_profile' }
    await press(card.querySelector<HTMLButtonElement>('[data-hb-config="preview"]')!)
    expect(textOf(card)).toContain('被 active_profile 改到了别处')
    nextResult = { status: 'refused', client: 'cursor', op: 'preview', code: 'moved', by: 'APPDATA (network)' }
    await press(card.querySelector<HTMLButtonElement>('[data-hb-config="preview"]')!)
    expect(textOf(card)).toContain('环境变量 APPDATA 把 Cursor 的配置放在网络路径上（以 \\\\ 或 // 开头）')
    act(() => setUiLocale('en'))
    expect(textOf(card)).toContain('The APPDATA environment variable puts the settings of Cursor on a network path (starting with \\\\ or //)')
    act(() => setUiLocale('zh'))
    // Found in a file of the tool: the variable is still called one, with the file it stands in.
    nextResult = { status: 'refused', client: 'cursor', op: 'preview', code: 'moved', by: 'PI_CONFIG_DIR (~/.omp/.env)' }
    await press(card.querySelector<HTMLButtonElement>('[data-hb-config="preview"]')!)
    expect(textOf(card)).toContain('被环境变量 PI_CONFIG_DIR (~/.omp/.env) 改到了别处')
    nextResult = { status: 'refused', client: 'cursor', op: 'preview', code: 'moved', by: '~/.env (> 1 MiB)' }
    await press(card.querySelector<HTMLButtonElement>('[data-hb-config="preview"]')!)
    expect(textOf(card)).toContain('配置位置可能被 ~/.env (> 1 MiB) 改到了别处')
    nextResult = { status: 'refused', client: 'cursor', op: 'preview', code: 'moved', by: '%LOCALAPPDATA%\\Claude-3p' }
    await press(card.querySelector<HTMLButtonElement>('[data-hb-config="preview"]')!)
    expect(textOf(card)).toContain('面板无法确定你现在用的是哪种模式')
    act(() => setUiLocale('en'))
    expect(textWithoutLangToggle(card)).not.toMatch(HAN)
    expect(textOf(card)).toContain('third-party mode')
  })

  it('写完后切到别的工具再回来，点一下就能找回撤回按钮和备份名，不会再写一次', async () => {
    setUiLocale('zh')
    const base = enabledLiveView({ sessionId: SID, connected: false, canWriteConfig: true })
    const written: ClientConfigResult = {
      status: 'written', client: 'cursor', mode: 'add', path: '/home/u/.cursor/mcp.json', backup: 'mcp.json.dsh-bridge-7.bak', undoToken: 'u'.repeat(22),
    }
    const ops: string[] = []
    const { host } = mountPanel(base, {
      connectorCliPath: CLI, connectorNodePath: NODE,
      async onAction(action) {
        if (action.kind !== 'client-config') return base
        ops.push(action.op)
        return { ...base, clientConfig: written }
      },
    })
    const card = host.querySelector<HTMLDetailsElement>('[data-hb="client-connect"]')!
    act(() => { card.open = true })
    const pick = (client: string) => act(() => { card.querySelector<HTMLInputElement>(`input[value="${client}"]`)!.click() })
    for (const away of [undefined, 'codex']) {
      if (away) pick(away)
      expect(card.querySelector('[data-hb-config="undo"]')).toBeNull()
      pick('cursor')
      await press(card.querySelector<HTMLButtonElement>('[data-hb-config="preview"]')!)
      expect(textOf(card.querySelector('[data-hb-config="written-box"]')!)).toContain('mcp.json.dsh-bridge-7.bak')
      expect(card.querySelector('[data-hb-config="undo"]')).not.toBeNull()
    }
    expect(ops).toEqual(['preview', 'preview'])
  })
})
