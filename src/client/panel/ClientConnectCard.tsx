import { useId, useRef, useState, type ComponentProps, type KeyboardEvent, type SyntheticEvent } from 'react'
import { localize, type UiLocale } from '../i18n.ts'
import type { CopyResult } from '../panel-jobs.ts'
import type { McpClient } from '../../client-catalog.ts'
import type { InstalledClient, InstalledState } from '../../client-installed.ts'
import {
  CLIENT_CONNECT_CATALOG, CLIENT_GROUPS, COMMON_CLIENTS, CopyButton, MCP_CLIENTS, buildClientQuickCommand, clientDisplayName, clientLocations, usesFirstFolder,
  foldOnEscape, installedOrder, installedState, isImeKey, isSafeConnectorCliPath, isSafeConnectorNodePath, isUserWritableClient, retired, searchClients,
  type ClientConfigRunner,
} from './PanelPrimitives.tsx'
import { ClientConfigWriter } from './ClientConfigWriter.tsx'
import { useCardOrder } from './useInstalledClients.ts'

/** Enough to choose from without pushing the command out of view. */
const RESULT_LIMIT = 8

const NONE: readonly InstalledClient[] = []

const STATE_WORDS: Record<InstalledState, string> = { installed: '已装', configured: '已配置', outdated: '要更新', check: '需检查' }

/** The word next to a tool's name, which a screen reader reads as one with it but for the comma. */
export function StateTag({ state, locale }: { state: InstalledState | undefined; locale: UiLocale }) {
  return state && <span className="hb-client-state" data-hb-state={state}>
    <span className="hb-sr-only">{locale === 'en' ? ', ' : '，'}</span>{localize(STATE_WORDS[state], locale)}
  </span>
}

const hasHint = (state?: InstalledState) => state !== undefined && state !== 'installed'

/** What is already there for the chosen tool, before the owner adds it again. */
function StateHint({ client, state, locale }: { client: McpClient; state?: InstalledState; locale: UiLocale }) {
  if (!hasHint(state)) return null
  const text = state === 'configured' ? '{name} 已配置好桥接，不用再加一次。'
    : state === 'check' ? '{name} 的桥接配置需要检查：可能已停用、缺少设置、指向别处，或文件读不了。'
    : '{name} 里的桥接配置要更新。点「写入配置」看要改什么。'
  return <p className="hb-hint" data-hb-client="state">{localize(text, locale).replace('{name}', () => MCP_CLIENTS[client])}</p>
}

export function hasConnector(path: unknown): path is string {
  return isSafeConnectorCliPath(path) && path !== 'dsh-bridge.mjs'
}

export function SetupCommand({ command, locale, tooOld }: { command: string; locale: UiLocale; tooOld?: boolean }) {
  if (tooOld) return <p className="hb-hint">{localize('本机的连接器太旧，不能添加新工具。请检查 <DSH_HOME>/connector/current 能否写入，然后重启 DSH。', locale)}</p>
  if (!command) return <p className="hb-hint">{localize('连接器放不进 <DSH_HOME>/connector/current，请检查该目录能否写入、是否有别的文件，然后重启 DSH。', locale)}</p>
  return <>
    <p className="hb-text">{localize('在终端运行命令，按输出说明添加配置。Windows 请用 PowerShell。', locale)}</p>
    {command.startsWith('node ') && <p className="hb-hint">{localize('请先确认已安装 Node.js 24 或更高版本。', locale)}</p>}
    <CommandPreview key={command} command={command} locale={locale} />
  </>
}

function CommandPreview({ command, locale }: { command: string; locale: UiLocale }) {
  const id = useId()
  const [result, setResult] = useState<CopyResult>()
  return (
    <div className="hb-remember-config">
      <pre className="hb-mono" id={id} dir="ltr">
        {/* A line may end anywhere in a path, but not inside an option or a short name such as dsh-bridge.mjs. */}
        {command.split(/(--[\w-]+|(?<![\w.-])[\w.]+(?:-[\w.]+)+(?![\w.-]))/).map((part, i) => i % 2 && part.length <= 24 ? <span key={i} style={{ whiteSpace: 'nowrap' }}>{part}</span> : part)}
      </pre>
      <div className="hb-actions">
        <CopyButton value={command} what="连接命令" whatEn={localize('连接命令', locale)}
          target={id} locale={locale} onResult={setResult} />
        <span className="hb-hint" role="status">
          {result === 'copied' && localize('连接命令已复制。', locale)}
          {result === 'selected' && localize('已选中命令，请用复制快捷键。', locale)}
          {result === 'manual' && localize('请手动选中并复制命令。', locale)}
        </span>
      </div>
    </div>
  )
}

/** Where the printed settings go. The connector path is the best evidence of the host system. */
function SetupTarget({ client, connectorCliPath = '', locale }: { client: McpClient; connectorCliPath?: string; locale: UiLocale }) {
  const windows = /^[A-Za-z]:/.test(connectorCliPath) || (!connectorCliPath.startsWith('/') && /^win/i.test(navigator.platform))
  const host = connectorCliPath.startsWith('/') ? connectorCliPath : navigator.platform
  const darwin = /^(?:\/Users\/|mac)/i.test(host) || (/^(?:\/home\/|\/root\/|linux)/i.test(host) ? false : undefined)
  const { files, label } = clientLocations(windows, (zh, en) => locale === 'en' ? en : zh, { darwin })[client]
  const codexHome = label.includes('$CODEX_HOME')
  const hints = [
    files.length > 1 && (usesFirstFolder(client, windows) ? '从上往下看，用第一个已经存在的文件夹。'
      : client === 'codebuddy' ? '编辑器只读 mcp.json。命令行版优先读 .mcp.json，没有它才读 mcp.json。两份都在时，两份都要加。' : '列出多处时，选一处即可。'),
    codexHome && '没有设置 CODEX_HOME 时，打开 ~/.codex 文件夹里的 config.toml。',
    (codexHome || label.includes('~/')) &&
      (windows ? '~ 是你的用户文件夹，在资源管理器地址栏输入 %USERPROFILE% 即可打开。' : '~ 是你的用户文件夹。'),
    files.some(file => file.startsWith('.')) && '以 . 开头的路径在项目文件夹里。',
  ].filter(hint => hint !== false)
  return (
    <>
      <dl className="hb-kv" data-hb-client="target">
        <dt className="hb-k">{localize('配置位置', locale)}</dt>
        <dd className="hb-v">
          {label.split(/ (?:或|or|\/) /).map(place => <div key={place} className="hb-mono hb-id">{place}</div>)}
        </dd>
        <dt className="hb-k">{localize('配置格式', locale)}</dt>
        <dd className="hb-v hb-mono">{CLIENT_CONNECT_CATALOG.find(c => c.id === client)?.format}</dd>
      </dl>
      {hints.length > 0 && <p className="hb-hint">{hints.map(hint => localize(hint, locale)).join(locale === 'en' ? ' ' : '')}</p>}
    </>
  )
}

export function ClientConnectCard({ locale, connectorCliPath, connectorNodePath, canWriteConfig, locked = false, onClientConfig, view, tooOld, installed = NONE, onToggle }: {
  view?: ComponentProps<typeof ClientConfigWriter>['view']
  tooOld?: boolean
  /** Tools found on this computer. Empty until known, and on a host that cannot tell. */
  installed?: readonly InstalledClient[]
  onToggle?: (event: SyntheticEvent<HTMLDetailsElement>) => void
  locale: UiLocale
  connectorCliPath?: string
  connectorNodePath?: string
  canWriteConfig?: boolean
  locked?: boolean
  onClientConfig?: ClientConfigRunner
}) {
  const id = useId()
  const picksRef = useRef<HTMLDivElement>(null)
  const [client, setClient] = useState<McpClient>('t3')
  const [text, setText] = useState('')
  // Follows the text, except while an input method is still composing it.
  const [query, setQuery] = useState('')
  const found = searchClients(query)
  const { order, inUse, onCardToggle } = useCardOrder(installed, onToggle)
  // The line about the chosen tool is there from the choice on or not at all: coming later, it would push the buttons down.
  const [atChoice, setAtChoice] = useState<readonly InstalledClient[]>()
  const choose = (next: McpClient) => { setClient(next); setAtChoice(installed) }
  const here = installedOrder(order)
  const usual = COMMON_CLIENTS.filter(id => !here.includes(id))
  const picks: readonly McpClient[] = found === undefined ? here.length ? here : usual : found.length ? found.slice(0, RESULT_LIMIT) : ['generic']
  const others = found === undefined && here.length ? usual : []
  /** The heading over them already says "installed". */
  const tagOf = (id: McpClient) => {
    const state = installedState(installed, id)
    return state === 'installed' && found === undefined && here.includes(id) ? undefined : state
  }
  const optionOf = (id: McpClient) => {
    const state = installedState(installed, id)
    return <option key={id} value={id}>
      {clientDisplayName(id, locale) + (!state || (state === 'installed' && here.includes(id)) ? '' : ' · ' + localize(STATE_WORDS[state], locale))}
    </option>
  }
  const status = found === undefined ? here.length ? '本机已装（找到 {here} 款）' : '常用工具'
    : found.length === 0 ? '没有找到“{query}”，已选的工具不变。如果它支持 MCP，可以选 Generic MCP。'
    : found.length > RESULT_LIMIT ? '找到 {count} 款，先显示前 {shown} 款。继续输入可缩小范围。' : '找到 {count} 款'
  const command = hasConnector(connectorCliPath)
    ? buildClientQuickCommand(client, { connectorCliPath, connectorNodePath, lang: locale }) : ''
  const canWrite = Boolean(
    canWriteConfig && onClientConfig && hasConnector(connectorCliPath)
    && isSafeConnectorNodePath(connectorNodePath, connectorCliPath) && isUserWritableClient(client),
  )

  function onSearchKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (isImeKey(event)) return
    if (event.key === 'Escape' && text !== '') {
      // The first Escape clears the search, the next one closes the card.
      event.stopPropagation()
      setText('')
      setQuery('')
    } else if (event.key === 'Enter' && found?.length) {
      choose(found[0]!)
    } else if (event.key === 'ArrowDown') {
      const group = picksRef.current
      ;(group?.querySelector<HTMLElement>('input:checked') ?? group?.querySelector<HTMLElement>('input'))?.focus()
    } else return
    event.preventDefault()
  }

  const pickOf = (pick: McpClient) => (
    <label key={pick} className="hb-client-pick">
      <input type="radio" className="hb-radio" name={id} value={pick} checked={client === pick} onChange={() => choose(pick)} />
      <span>{found === undefined && !retired[pick] ? MCP_CLIENTS[pick] : clientDisplayName(pick, locale)}</span>
      <StateTag state={tagOf(pick)} locale={locale} />
    </label>
  )

  return (
    <details className="hb-details" data-hb="client-connect" onKeyDown={foldOnEscape} onToggle={event => {
      if (event.target === event.currentTarget && !event.currentTarget.open) setAtChoice(undefined)
      onCardToggle(event)
    }}>
      <summary className="hb-details-summary">
        {localize('连接其他编程工具（{count} 款）', locale).replace('{count}', String(CLIENT_CONNECT_CATALOG.length))}
      </summary>
      <div className="hb-details-body" {...inUse}>
        <label className="hb-field">
          <span className="hb-label">{localize('搜索编程工具', locale)}</span>
          <input type="search" className="hb-input hb-client-search" data-hb-client="search" value={text}
            placeholder={localize('名称或别名，如 赫尔墨斯、omp、claw', locale)}
            autoComplete="off" spellCheck={false} maxLength={64} aria-controls={id + 'picks'}
            onChange={event => {
              setText(event.currentTarget.value)
              if (!(event.nativeEvent as InputEvent).isComposing) setQuery(event.currentTarget.value)
            }}
            onCompositionEnd={event => setQuery(event.currentTarget.value)}
            onKeyDown={onSearchKeyDown} />
        </label>
        <p className="hb-hint hb-client-status" role="status" id={id + 'status'}>
          {localize(status, locale).replace('{here}', String(here.length)).replace('{count}', String(found?.length)).replace('{shown}', String(RESULT_LIMIT))
            .replace('{query}', () => query.trim())}
        </p>
        <div className="hb-client-lists" data-hb-client="picks" ref={picksRef} id={id + 'picks'}>
          <div className="hb-client-picks" role="radiogroup" aria-labelledby={id + 'status'}>{picks.map(pickOf)}</div>
          {others.length > 0 && <>
            <p className="hb-hint hb-client-rest" id={id + 'others'}>{localize('其他常用工具', locale)}</p>
            <div className="hb-client-picks" role="radiogroup" aria-labelledby={id + 'others'}>{others.map(pickOf)}</div>
          </>}
        </div>
        <label className="hb-field">
          <span className="hb-label">{localize('从全部 {count} 款中选择', locale).replace('{count}', String(CLIENT_CONNECT_CATALOG.length))}</span>
          <select className="hb-select" value={client} onChange={event => choose(event.currentTarget.value as McpClient)}>
            {here.length > 0 && (
              <optgroup label={localize('本机已装', locale)}>
                {here.map(optionOf)}
              </optgroup>
            )}
            {CLIENT_GROUPS.map(group => {
              const more = CLIENT_CONNECT_CATALOG.filter(c => c.group === group.id && !here.includes(c.id))
              return more.length > 0 && (
                <optgroup key={group.id} label={group[locale]}>
                  {more.map(c => optionOf(c.id))}
                </optgroup>
              )
            })}
          </select>
        </label>
        {hasHint(installedState(atChoice ?? order, client)) && (
          <StateHint client={client} state={installedState(installed, client)} locale={locale} />
        )}
        {canWrite ? (
          <ClientConfigWriter key={client} client={client} view={view} locale={locale} locked={locked}
            onClientConfig={onClientConfig!} fallbackCommand={<SetupCommand command={command} locale={locale} tooOld={tooOld} />} />
        ) : (
          <SetupCommand command={command} locale={locale} tooOld={tooOld} />
        )}
        {command && <>
          <SetupTarget client={client} connectorCliPath={connectorCliPath} locale={locale} />
          <p className="hb-hint">
            {canWrite
              ? localize('首次连接时，请在面板里手动确认配对。点击「写入配置」只会预览，确认后才修改配置文件。', locale)
              : localize('命令只显示配置，不会自动写入文件或访问个人对话。首次连接时，请在面板里手动确认配对。', locale)}
          </p>
        </>}
      </div>
    </details>
  )
}
