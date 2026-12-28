/** Preview, write and undo a client's user-level config. Shared by `ClientConnectCard` (manual) and `EnrollProfile` (remembered). */
import { useState, type ReactNode } from 'react'
import { localize, t, type UiLocale } from '../i18n.ts'
import type { McpClient } from '../../client-catalog.ts'
import type {
  BridgeView,
  ClientConfigChange,
  ClientConfigErrorCode,
  ClientConfigNotice,
  ClientConfigOp,
  ClientConfigResult,
} from '../remote.ts'
import { MCP_CLIENTS, foldOnEscape, type ClientConfigRunner } from './PanelPrimitives.tsx'

type Refused = Extract<ClientConfigResult, { status: 'refused' }>

const boxes = { preview: 'preview', 'already-configured': 'already', written: 'written', undone: 'undone', refused: 'blocked' }

const refusals: Record<ClientConfigErrorCode, (tool: string, by: string) => [zh: string, en: string]> = {
  'missing-dir': tool => [
    `没找到 ${tool} 的配置文件夹。请先安装并打开一次 ${tool}，再试。`,
    `Could not find the configuration folder for ${tool}. Install and open ${tool} once, then try again.`,
  ],
  moved: (tool, by) => {
    if (/Claude-3p$/.test(by)) return [
      `${tool} 在这台电脑上用过第三方模式（用其他服务商的模型，不登录 claude.ai），这个模式另有一份配置，在 ${by}。面板无法确定你现在用的是哪种模式，因此未写入。请在 Claude 的「Settings → Developer」点「Edit config」找到正在用的文件，再用下方命令，在末尾加上 --config <配置文件路径> --write。`,
      `${tool} has run on this computer in third-party mode (another model provider, no claude.ai sign-in), which keeps its own settings in ${by}. The panel cannot tell which mode you use now, so nothing was written. In Claude, open Settings → Developer and click Edit config to find the file in use. Then use the command below and add --config <file path> --write.`,
    ]
    if (by.endsWith(' (network)')) {
      const variable = by.split(' ', 1)[0]
      return [
        `环境变量 ${variable} 把 ${tool} 的配置放在网络路径上（以 \\\\ 或 // 开头）。访问网络路径可能卡住，还会用你的账号登录那台电脑，因此面板没有访问，也未写入。请改用下方命令手动配置。`,
        `The ${variable} environment variable puts the settings of ${tool} on a network path (starting with \\\\ or //). Opening one can hang and signs in to that computer with your account, so the panel did not open it and nothing was written. Use the command below to configure it manually.`,
      ]
    }
    // A variable found in a .env file comes as `NAME (file)`.
    const variable = /^[A-Z_]+(?: \(|$)/.test(by), unread = by.endsWith('(> 1 MiB)')
    return [
      `${tool} 的配置位置${unread ? '可能' : ''}被${variable ? '环境变量' : ''} ${by} 改到了别处，面板无法确定该写哪个文件，因此未写入。请改用下方命令，在末尾加上 --config <配置文件路径> --write，自己指定要写的文件。`,
      `${variable ? `The ${by} environment variable` : by} ${unread ? 'may move' : 'moves'} where ${tool} keeps its settings, and the panel cannot tell which file to write, so nothing was written. Use the command below and add --config <file path> --write to name the file yourself.`,
    ]
  },
  'multiple-configs': tool => [
    `${tool} 同时存在多份配置文件，无法自动决定写哪一份。请改用下方命令手动合并，或只保留一份后再试。`,
    `Multiple configuration files were found for ${tool}, so the bridge cannot choose one automatically. Use the command below to merge manually, or keep a single file and try again.`,
  ],
  jsonc: tool => [
    `${tool} 的配置文件里带有注释或尾逗号，自动写入会丢失它们，因此未修改文件。请改用下方命令，对照输出手动合并。`,
    `The configuration file for ${tool} contains comments or trailing commas, which automatic editing would remove, so the file was left unchanged. Use the command below and merge the output manually.`,
  ],
  format: tool => [
    `${tool} 的配置文件格式无效或包含自动写入暂不支持的语法，因此未修改文件。请先检查文件格式，或改用下方命令手动合并。`,
    `The configuration file for ${tool} has invalid syntax or formatting that automatic editing cannot safely preserve, so the file was left unchanged. Check the file format or use the command below to merge manually.`,
  ],
  conflict: tool => [
    `${tool} 的配置文件里已有同名的 dsh-bridge 条目，且参数或设置与当前配置不同，因此未覆盖。请核对原条目，或改用下方命令手动合并。`,
    `The configuration file for ${tool} already has a dsh-bridge entry with different options or extra fields, so it was not overwritten. Review the existing entry or use the command below to merge manually.`,
  ],
  path: tool => [
    `${tool} 的配置路径经过了符号链接、目录联接或非普通文件，安全起见已拒绝写入。请改用下方命令手动配置。`,
    `The configuration path for ${tool} goes through a symbolic link, junction, or non-regular file, so automatic writing was refused for safety. Use the command below to configure it manually.`,
  ],
  readonly: tool => [
    `${tool} 的配置文件或所在文件夹是只读的，当前没有写入权限，因此未修改文件。请修改文件权限后再试，或改用下方命令手动配置。`,
    `The configuration file or folder for ${tool} is read-only or not writable, so no changes were made. Adjust the file permissions and try again, or use the command below to configure it manually.`,
  ],
  busy: tool => [
    `${tool} 的配置文件正被其他程序占用，或同目录留有未清理的临时文件，这次未能写入。请关闭占用该文件的程序后再试，或改用下方命令手动配置。`,
    `The configuration file for ${tool} is in use by another program or has a leftover temporary file alongside it, so writing did not complete. Close the program using that file and try again, or use the command below to configure it manually.`,
  ],
  changed: tool => [
    `预览之后，${tool} 的配置文件、文件位置或要写的内容有变化，本次未写入。请先点「重新预览」，核对后再写。`,
    `The configuration file for ${tool}, its location or the entry to write changed after the preview, so nothing was written. Click "Preview again" and review it before writing.`,
  ],
  'stale-preview': () => [
    '这份预览已失效，本次未写入。请重新点「写入配置」生成新的预览。',
    'This preview is no longer valid, so nothing was written. Click "Write config" to generate a new preview.',
  ],
  'undo-modified': tool => [
    `写入之后，${tool} 的配置文件又有改动，撤回可能丢掉这些改动，因此未修改文件。请打开配置文件手动核对。`,
    `The configuration file for ${tool} was changed after the entry was written. Undoing could discard those changes, so the file was left unchanged. Open it to review manually.`,
  ],
  'undo-missing': () => [
    '配置文件里已经找不到这次写入的 dsh-bridge 条目，无需撤回。',
    'The dsh-bridge entry that was written is no longer in the configuration file, so there is nothing to undo.',
  ],
  'stale-undo': () => [
    '这次撤回凭证已失效或已经撤回过，未修改文件。请直接查看配置文件。',
    'This undo token has expired or was already used, so the file was left unchanged. Check the configuration file directly.',
  ],
  'codex-tools': () => [
    'Codex 配置文件里保留了你的工具授权（.tools）设置，为避免丢失授权，已拒绝自动移除。请手动删除 [mcp_servers.dsh-bridge] 及相关子段。',
    'Your Codex configuration keeps tool approval settings (.tools), so automatic removal was refused to preserve them. Delete [mcp_servers.dsh-bridge] and its subtables manually.',
  ],
  'codewhale-keys': () => [
    'Codewhale 配置文件里同时出现了 servers 和 mcpServers 两个键，Codewhale 无法同时读取它们，因此未修改文件。请先手动合并到一个键下，再重试。',
    'The Codewhale configuration file defines both servers and mcpServers, which Codewhale cannot read together, so the file was left unchanged. Merge them under one key manually and try again.',
  ],
  'junie-timeout': () => [
    '配置文件里的旧版 dsh-bridge 条目缺少 timeout，因此未修改文件。请打开配置文件（默认是 ~/.junie/mcp/mcp.json），在 dsh-bridge 条目里加上 "timeout": 620000，保存后点「重试」。',
    'The legacy dsh-bridge entry in the configuration file has no timeout, so the file was left unchanged. Open the file (~/.junie/mcp/mcp.json by default), add "timeout": 620000 to the dsh-bridge entry, save it and click "Try again".',
  ],
  disabled: () => [
    'ZeroClaw 配置文件里已有 [mcp] 段，但没有启用（缺少 enabled = true）。桥接不改你已有的设置，因此未修改文件。请先手动在 [mcp] 下设置 enabled = true，再重试。',
    'The ZeroClaw configuration already has an [mcp] section, but it is not enabled (enabled = true is missing). The bridge does not change your existing settings, so the file was left unchanged. Set enabled = true under [mcp] manually and try again.',
  ],
  unsupported: tool => [
    `${tool} 目前不支持从面板直接写入用户级配置。请使用下方的终端命令完成配置。`,
    `Direct user-level config writing from the panel is not supported for ${tool}. Use the terminal command below instead.`,
  ],
  'not-ready': () => [
    '桥接连接器或 DSH 自带 Node 路径尚未就绪，暂时无法写入配置。请稍后刷新面板再试。',
    'The bridge connector or bundled Node path is not ready yet, so configuration writing is temporarily unavailable. Refresh the panel and try again shortly.',
  ],
  io: tool => [
    `读写 ${tool} 的配置文件时出错，文件未更改。请检查文件夹权限和磁盘空间后再试，或改用下方命令手动配置。`,
    `Could not read or write the configuration file for ${tool}, and the file was left unchanged. Check folder permissions and disk space and try again, or use the command below to configure it manually.`,
  ],
}

const noticeTexts: Record<ClientConfigNotice, (tool: string) => [zh: string, en: string]> = {
  'windows-spaces': tool => [
    `提示：Windows 版 ${tool} 会在空格处截断启动命令。如果当前路径带空格，桥接可能无法启动，请改用不含空格的路径或下方终端命令。`,
    `Note: On Windows, ${tool} splits launch commands at spaces. If the paths contain spaces, the bridge may fail to start; use paths without spaces or the terminal command below.`,
  ],
  retired: tool => [
    `提示：${tool} 已停止服务，此配置仅供已安装的版本使用。`,
    `Note: ${tool} has been discontinued. Use this entry only with an existing installation.`,
  ],
  unmaintained: tool => [
    `提示：${tool} 官方已不再积极维护，此配置仅供已安装的版本使用。`,
    `Note: ${tool} is no longer actively maintained. Use this entry only with an existing installation.`,
  ],
  'junie-shared': () => [
    '提示：默认情况下，junie-cli 和 jetbrains-ai 共用同一份配置文件，它只供 Junie 使用。要在 JetBrains AI Assistant 里用，请到 IDE 的 Settings | Tools | AI Assistant | Model Context Protocol (MCP) 添加。',
    'Note: By default, junie-cli and jetbrains-ai share the same configuration file, which only Junie reads. For JetBrains AI Assistant, add the bridge in the IDE under Settings | Tools | AI Assistant | Model Context Protocol (MCP).',
  ],
  'zeroclaw-grant': () => [
    '提示：配置文件里原来没有 [mcp] 段时，会一并写入 enabled = true，也就是启用 ZeroClaw 的 MCP。另外还需要把 dsh-bridge 加到 mcp_bundles.<组名>.servers，再把组名加到 agents.<助手名>.mcp_bundles，重开会话后生效。',
    'Note: If the configuration file has no [mcp] section yet, enabled = true is written with the entry, which turns MCP on in ZeroClaw. Also add dsh-bridge to mcp_bundles.<bundle>.servers and add that bundle to agents.<agent>.mcp_bundles, then restart the session.',
  ],
  'codewhale-migration': () => [
    '提示：当前写入的是旧版 ~/.deepseek/mcp.json。如果之后新建 ~/.codewhale/mcp.json，旧文件将不再加载。',
    'Note: This updates the legacy ~/.deepseek/mcp.json file. If you later create ~/.codewhale/mcp.json, Codewhale will stop reading the legacy file.',
  ],
  'void-legacy': () => [
    '提示：这个文件只有旧版 Void（基于 VS Code）会读。用新版 Void 时，请先把桥接加到 Claude Code、Codex 或 Cursor，再打开 Void 的 Settings → Plugins，从 In your other apps 里添加。',
    'Note: Only the old Void (built on VS Code) reads this file. For the new Void, add the bridge to Claude Code, Codex or Cursor first, then add it in Void under Settings → Plugins → In your other apps.',
  ],
  'augment-panel': () => [
    '提示：这是 Auggie CLI 的配置，官方没有说明编辑器插件会读它。插件里请打开 Augment 设置面板的 MCP 部分，点 Import from JSON 添加。',
    'Note: This is the Auggie CLI configuration. The Augment docs do not say that the editor extension reads it. For the extension, use Import from JSON in the MCP section of the Augment Settings Panel.',
  ],
  'copilot-shared': () => [
    '提示：VS Code Copilot 和 Copilot CLI 共用这份文件，加一次两边都能用。以前加在项目 .vscode/mcp.json 里的桥接条目请删掉，免得重复。',
    'Note: VS Code Copilot and Copilot CLI share this file, so one entry serves both. If you added the bridge to a project’s .vscode/mcp.json before, delete that entry to avoid a duplicate.',
  ],
  'windsurf-moved': () => [
    '提示：Windsurf 现名 Devin Desktop，改读这份文件。旧文件 ~/.codeium/windsurf/mcp_config.json 默认不再读取，里面的桥接条目可以删掉。',
    'Note: Windsurf is now Devin Desktop and reads this file. It no longer reads ~/.codeium/windsurf/mcp_config.json by default, so you can delete the bridge entry there.',
  ],
  'codebuddy-files': tool => [
    `提示：${tool} 的编辑器只读 mcp.json。命令行版优先读同一文件夹里的 .mcp.json，没有它才读 mcp.json。请核对上面是哪一份。只有 .mcp.json 时，编辑器看不到桥接，要用的话请用终端命令把桥接也加到 mcp.json。`,
    `Note: The ${tool} editor reads only mcp.json. The CLI prefers .mcp.json in the same folder and reads mcp.json only when that one is missing. Check which one is named above. With only .mcp.json, the editor does not see the bridge. To use it there, add it to mcp.json too with the terminal command.`,
  ],
  'codebuddy-next': () => [
    '提示：两份文件一次写一份。写好这份后，点「继续写另一份」。',
    'Note: The two files are written one at a time. After this one, click “Continue with the other file”.',
  ],
  'location-variable': tool => [
    `提示：如果你用环境变量改过 ${tool} 的配置位置，请核对上面的路径。`,
    `Note: If you use an environment variable to change where ${tool} keeps its settings, check the path above.`,
  ],
}

/** Everything else stays: the earlier entry lacked only the time limit. */
const onlyLimit = (change: ClientConfigChange) =>
  change.limit !== undefined && change.previousEntry === change.nextEntry && change.previousNode === undefined && change.previousDshHome === undefined
  && change.previousProfile === undefined

function ChangePaths({ change, profile, locale }: { change: ClientConfigChange; profile?: string; locale: UiLocale }) {
  const { previousEntry, nextEntry, previousNode, nextNode, previousDshHome, nextDshHome, previousProfile } = change
  const rows: [before: string, after: string][] = []
  if (previousNode !== undefined) rows.push([`Node: ${previousNode}`, `Node: ${nextNode}`])
  if (previousDshHome !== undefined) rows.push([`DSH_HOME: ${previousDshHome || '—'}`, `DSH_HOME: ${nextDshHome || '—'}`])
  if (previousProfile !== undefined) rows.push([`--profile ${previousProfile}`, profile ? `--profile ${profile}` : '—'])
  // Shown even when unchanged if nothing else is: the way Node is started may be all that differs.
  if (onlyLimit(change)) return null
  if (previousEntry !== nextEntry || !rows.length) rows.unshift([previousEntry, nextEntry])
  const side = (label: string, at: 0 | 1) => (
    <>
      <dt className="hb-k">{label}</dt>
      <dd className="hb-v">
        {rows.map(row => <div key={row[at]} className="hb-mono hb-id" dir="ltr">{row[at]}</div>)}
      </dd>
    </>
  )
  return previousProfile !== undefined ? <>{side(t('改前', 'Before', locale), 0)}{side(t('改后', 'After', locale), 1)}</>
    : <>{side(t('改前路径', 'Previous path', locale), 0)}{side(t('改后路径', 'New path', locale), 1)}</>
}

export function ClientConfigWriter({ client, profile, view, locale, locked, onClientConfig, fallbackCommand }: {
  client: McpClient
  profile?: string
  /** Says which tools' access this conversation has now. */
  view?: Pick<BridgeView, 'sessionId' | 'rememberedProfiles'>
  locale: UiLocale
  locked: boolean
  onClientConfig: ClientConfigRunner
  fallbackCommand: ReactNode
}) {
  // A string means the action itself failed, already in words.
  const [result, setResult] = useState<ClientConfigResult | string | null>(null)
  const [undoFailure, setUndoFailure] = useState<{ token?: string; why: Refused | string } | null>(null)
  // Which button is at work. There can be two that undo.
  const [busy, setBusy] = useState<string | null>(null)
  // "Nothing to write" rests on the other tool's access, and goes when this conversation no longer has that.
  const by = result !== null && typeof result !== 'string' && result.status === 'already-configured' ? result.by : undefined
  if (by && view && !view.rememberedProfiles?.some(r => r.profile === by && r.sessionId === view.sessionId && !r.unreadable)) setResult(null)
  const tool = MCP_CLIENTS[client]
  const disabled = locked || busy !== null
  const say = (zh: string, en: string) => t(zh, en, locale)

  async function run(op: ClientConfigOp, token?: string) {
    setBusy(op + (token ?? ''))
    try {
      const next = await onClientConfig({ kind: 'client-config', op, client, ...(profile ? { profile } : {}), ...(token ? { token } : {}) })
      if (next === null) return
      // A failed undo keeps the written result on screen, with its file, backup and undo button.
      const failure = op === 'undo' && (typeof next === 'string' || next.status === 'refused') ? next : null
      setUndoFailure(failure === null ? null : { token, why: failure })
      if (failure === null) setResult(next)
    } finally {
      setBusy(null)
    }
  }

  const problem = (failure: Refused | string) => typeof failure === 'string' ? localize(failure, locale) : say(...refusals[failure.code](tool, failure.by ?? ''))
  const button = (op: ClientConfigOp, label: string, working: string, token?: string, primary = false, name = op === 'write' ? 'confirm' : op as string) => (
    <button type="button" className={primary ? 'hb-btn hb-btn--primary' : 'hb-btn'} data-hb-config={name} disabled={disabled}
      onClick={() => void run(op, token)}>
      {busy === op + (token ?? '') ? working : label}
    </button>
  )
  // Previewing again is all it takes, so the command stays folded.
  const outdated = result !== null && typeof result !== 'string' && result.status === 'refused' && (result.code === 'changed' || result.code === 'stale-preview')
  const previewing = say('正在预览…', 'Previewing…')
  const file = (label: string, { path, backup }: { path: string; backup?: string }, more?: ReactNode) => (
    <dl className="hb-kv">
      <dt className="hb-k">{label}</dt>
      <dd className="hb-v hb-mono hb-id" dir="ltr">{path}</dd>
      {backup && (
        <>
          <dt className="hb-k">{say('备份文件', 'Backup file')}</dt>
          <dd className="hb-v hb-mono hb-id" dir="ltr">{backup}</dd>
        </>
      )}
      {more}
    </dl>
  )
  const configFile = say('配置文件', 'Config file')
  const restart = say(`下一步：重启 ${tool}，让它调用一次 bridge_health。`, `Next: restart ${tool} and have it call bridge_health once.`)
  const notices = (list: readonly ClientConfigNotice[] = []) =>
    list.map(notice => <p key={notice} className="hb-hint">{say(...noticeTexts[notice](tool))}</p>)

  const undoNote = (update: boolean) => (
    <span className="hb-hint">
      {update
        ? say('撤回会恢复成更新前的旧条目，不影响文件里的其他配置。', 'Undo restores the previous entry and leaves other settings intact.')
        : say('撤回只会移除刚加入的这一条，不影响文件里的其他配置。', 'Undo removes only the entry just added and leaves other settings intact.')}
    </span>
  )
  const undoProblem = (token: string) => undoFailure?.token === token && <p className="hb-error-text" role="alert">{problem(undoFailure.why)}</p>

  function content(shown: ClientConfigResult | string) {
    if (typeof shown === 'string' || shown.status === 'refused') {
      return (
        <>
          <p className="hb-banner hb-tone--warn" role="alert">{problem(shown)}</p>
          {typeof shown !== 'string' && shown.path && file(say('找不到的文件夹', 'Missing folder'), { path: shown.path })}
          <div className="hb-actions">
            {button('preview', outdated ? say('重新预览', 'Preview again') : say('重试', 'Try again'), previewing, undefined, outdated)}
          </div>
        </>
      )
    }
    const update = 'mode' in shown && shown.mode === 'update'
    switch (shown.status) {
      case 'preview': return (
        <>
          <p className="hb-text">
            {shown.change?.previousProfile
              ? say(`${MCP_CLIENTS[shown.change.previousProfile]} 和 ${tool} 共用这份配置文件，里面的桥接条目用的是 ${shown.change.previousProfile} 的授权。这个对话没有这条授权：它已被撤销，或给了别的对话。更新后，${profile
                ? `两款都改用 ${profile} 的授权` : '两款每次连接都要用六位数字配对'}（更新前会在同目录自动备份原文件）：`,
              `${MCP_CLIENTS[shown.change.previousProfile]} and ${tool} share this file. Its bridge entry uses the access for ${shown.change.previousProfile}, which was revoked or belongs to another conversation. After the update, ${profile
                ? `both use the access for ${profile}` : 'both need a six-digit code each time they connect'} (a backup of the original will be saved alongside it):`)
              : update
              ? shown.change && onlyLimit(shown.change)
                ? say(`给桥接条目加上 ${shown.change.limit}，bridge_wait 等得久时就不会被这个工具中断（更新前会在同目录自动备份原文件）：`, `Add ${shown.change.limit} to the bridge entry, so that this tool does not cut off a long bridge_wait (a backup of the original file will be saved alongside it):`)
                : say('把旧路径换成新路径（更新前会在同目录自动备份原文件）：', 'Replace the old bridge path with the new path (a backup of the original file will be saved alongside it):')
              : shown.fileExists
                ? say('预览将写入的配置文件（写入前会在同目录自动备份原文件）：', 'Preview of the configuration file to update (a backup of the original file will be saved alongside it):')
                : say('预览将新建的配置文件：', 'Preview of the configuration file to create:')}
          </p>
          {file(configFile, { path: shown.path }, shown.change && <ChangePaths change={shown.change} profile={profile} locale={locale} />)}
          <span className="hb-label">{update ? say('更新后的配置', 'Updated entry') : say('将加入的配置', 'Entry to add')}</span>
          <pre className="hb-mono" dir="ltr">{shown.snippet}</pre>
          {notices(shown.notices)}
          <div className="hb-actions">
            {update ? button('write', say('更新配置', 'Update config'), say('正在更新…', 'Updating…'), shown.token, true)
              : button('write', say('确认写入', 'Confirm write'), say('正在写入…', 'Writing…'), shown.token, true)}
            <button type="button" className="hb-btn" data-hb-config="cancel" disabled={disabled} onClick={() => setResult(null)}>
              {say('取消', 'Cancel')}
            </button>
          </div>
        </>
      )
      case 'already-configured': return (
        <>
          <p className="hb-banner hb-tone--ok" role="status">
            {shown.by
              ? say(`不用再写。${tool} 和 ${MCP_CLIENTS[shown.by]} 共用这份配置文件，${MCP_CLIENTS[shown.by]} 已经写好了桥接条目，两款都能用。`,
                `Nothing to write. ${tool} and ${MCP_CLIENTS[shown.by]} share this config file, and ${MCP_CLIENTS[shown.by]} has already added the bridge entry. Both can use it.`)
              : say('已经配置好。配置文件里已有完全一致的桥接条目，无需重复写入。', 'Already configured. The config file already has the exact same bridge entry, so no changes are needed.')}
          </p>
          {shown.by && <p className="hb-text">{say(`两款用的都是 ${shown.by} 的授权，派出的任务都会显示「来自 ${shown.by}」。撤销 ${shown.by} 后，两款都会断开。`,
            `Both use the access saved for ${shown.by}, and tasks from either one show “From ${shown.by}”. Revoking ${shown.by} disconnects both.`)
            + (profile ? say(`${profile} 这条授权用不上，可以撤销。`, ` The access for ${profile} is not used and can be revoked.`) : '')}</p>}
          {file(configFile, shown)}
          <p className="hb-hint">{restart}</p>
          {notices(shown.notices)}
          <div className="hb-actions">{button('preview', say('重新检查', 'Check again'), say('正在检查…', 'Checking…'))}</div>
        </>
      )
      case 'written': return (
        <>
          <p className="hb-banner hb-tone--ok" role="status">{update ? say('已更新配置。', 'Configuration updated.') : say('已写入配置。', 'Configuration written.')}</p>
          {file(say('已写入文件', 'Written file'), shown)}
          <p className="hb-text">{restart}</p>
          {notices(shown.notices)}
          <div className="hb-actions">
            {shown.notices?.includes('codebuddy-next') && button('preview', say('继续写另一份', 'Continue with the other file'), previewing, undefined, true)}
            {button('undo', say('撤回', 'Undo'), say('正在撤回…', 'Undoing…'), shown.undoToken)}
            {undoNote(update)}
          </div>
          {undoProblem(shown.undoToken)}
        </>
      )
      case 'undone': return (
        <>
          <p className="hb-banner hb-tone--info" role="status">
            {update ? say('已撤回，配置文件已恢复成原来的旧条目。', 'Undone. The config file has been restored to the previous entry.')
              : shown.removedFile ? say('已撤回，刚新建的配置文件已删除。', 'Undone. The newly created config file has been removed.')
                : say('已撤回，刚加入的桥接条目已移除。', 'Undone. The bridge entry that was just added has been removed.')}
          </p>
          {file(configFile, shown)}
          <div className="hb-actions">{button('preview', say('重新写入配置', 'Write config again'), previewing)}</div>
        </>
      )
    }
  }

  /** The other file, written earlier. It keeps its own undo whatever comes of this one. */
  const earlier = (typeof result === 'string' ? undefined : result?.alsoWritten)?.map(other => (
    <div key={other.undoToken} className="hb-config-box" data-hb-config="also-written">
      <p className="hb-text">{say('另一份已经写好，可以单独撤回：', 'The other file is already written. You can undo it on its own:')}</p>
      {file(say('已写入文件', 'Written file'), other)}
      <div className="hb-actions">
        {button('undo', say('撤回这一份', 'Undo this file'), say('正在撤回…', 'Undoing…'), other.undoToken, false, 'undo-other')}
        {undoNote(other.mode === 'update')}
      </div>
      {undoProblem(other.undoToken)}
    </div>
  ))

  const status = typeof result === 'string' ? 'refused' : result?.status
  return (
    <div className="hb-config-writer" data-hb="config-writer">
      {!result || !status ? (
        <>
          <div className="hb-actions">{button('preview', say('写入配置', 'Write config'), previewing, undefined, true)}</div>
          <p className="hb-hint">
            {say('点击后会先预览要修改的文件和配置片段，确认后再写入。', 'Shows the target file and exact snippet to review before writing.')}
          </p>
        </>
      ) : <div className="hb-remember-config hb-config-box" data-hb-config={boxes[status] + '-box'}>{content(result)}{earlier}</div>}

      {status === 'refused' && !outdated ? fallbackCommand : (
        <details className="hb-details hb-config-cmd" onKeyDown={foldOnEscape}>
          <summary className="hb-details-summary">{say('改用终端命令', 'Use terminal command instead')}</summary>
          <div className="hb-details-body">{fallbackCommand}</div>
        </details>
      )}
    </div>
  )
}
