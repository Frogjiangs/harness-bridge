/** Explicit, single-file CLI action. Never search client homes or load an account. */
import { randomUUID } from 'node:crypto'
import { closeSync, fsyncSync, linkSync, lstatSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, dirname, extname, isAbsolute, join, parse, sep } from 'node:path'
import { continueYamlHint } from './cli-display.ts'
import { MCP_CLIENTS } from './client-catalog.ts'
import { hasWindowsAlias } from './dsh-home.ts'
import {
  callLimits, codexRemoval, executionSeconds, junieMigration, limitSetting, originalName, pairingChange, retirementNotice, usesTomlFile, zeroClawGrant, type ClientFilePlan,
} from './client-config-gen.ts'
import { prepareSettingsEdit, EditRefusal } from './client-config-edit.ts'

function configPath({ path, client }: ClientFilePlan) {
  const suffix = extname(path).toLowerCase()
  const extensions = client === 'hermes' ? ['.yaml', '.yml']
    : usesTomlFile(client) ? ['.toml'] : ['.json', '.jsonc']
  const windows = process.platform === 'win32'
  const raw = windows ? path.replaceAll('/', sep) : path
  const parts = raw.slice(parse(raw).root.length).split(sep)
  if (!isAbsolute(raw) || !extensions.includes(suffix) || (windows && !/^[a-z]:\\/i.test(raw)) ||
    parts.some(part => !part || part === '.' || part === '..' || (windows && (hasWindowsAlias(part) || /[:*?]/.test(part))))) {
    throw new EditRefusal('path')
  }
  // Do not follow symlinks or directory junctions, including in a path to a new file.
  for (let dir = dirname(raw); dirname(dir) !== dir; dir = dirname(dir)) {
    const stat = lstatSync(dir, { throwIfNoEntry: false })
    if (!stat) throw new EditRefusal('missing-parent')
    if (!stat.isDirectory()) throw new EditRefusal('path')
  }
  // Only resolve the two standard names inside the directory selected by --config.
  const file = windows ? basename(raw).toLowerCase() : basename(raw)
  if (client !== 'mimo-code' || (file !== 'mimocode.json' && file !== 'mimocode.jsonc')) return path
  const json = join(dirname(raw), 'mimocode.json')
  const jsonc = json + 'c'
  if (!lstatSync(json, { throwIfNoEntry: false })) return jsonc
  if (lstatSync(jsonc, { throwIfNoEntry: false })) throw new EditRefusal('mimo-files')
  return json
}

function snapshot(path: string) {
  const st = lstatSync(path, { throwIfNoEntry: false })
  if (!st) return undefined
  if (!st.isFile() || st.nlink !== 1) throw new EditRefusal('path')
  return readFileSync(path)
}

function discard(path: string) {
  try { unlinkSync(path) } catch { /* The result or the first error matters more than a leftover. */ }
}

/** Write a file that must not exist yet. A failure takes away only the file made here. */
function create(path: string, data: string | Buffer) {
  const fd = openSync(path, 'wx', 0o600)
  try {
    try {
      writeFileSync(fd, data)
      fsyncSync(fd)
    } finally { closeSync(fd) }
  } catch (err) {
    discard(path)
    throw err
  }
}

function changed(path: string, before: Buffer): boolean {
  try { return !snapshot(path)?.equals(before) } catch { return true }
}

function save(plan: ClientFilePlan, before: Buffer | undefined, after: string) {
  const { path } = plan
  const stage = path + '.dsh-bridge.tmp'
  const backup = before ? path + '.dsh-bridge-' + randomUUID() + '.bak' : undefined
  // An exclusive sibling also serializes two init writers. Never remove a pre-existing file.
  create(stage, after)
  let staged = true
  let backedUp = false, replacing = false
  try {
    if (configPath(plan) !== path) throw new EditRefusal('changed')
    if (before && backup) {
      create(backup, before)
      backedUp = true
      if (!snapshot(path)?.equals(before)) throw new EditRefusal('changed')
      replacing = true
      renameSync(stage, path)
      staged = false
      backedUp = false
    } else {
      // A new destination must never replace a file created after preview.
      linkSync(stage, path)
    }
    return backup
  } finally {
    // Only discard the backup made in this attempt if the replacement did not happen. A failed rename must prove it.
    if (backedUp && backup && !(replacing && changed(path, before!))) discard(backup)
    // The destination is already complete here, so a leftover temporary file does not turn success into failure.
    if (staged) discard(stage)
  }
}

/** An entry that conflicts on write but still comes out exactly lacks only the time limit. */
function removable(plan: ClientFilePlan, source: string): boolean {
  try { return prepareSettingsEdit({ ...plan, mode: 'remove' }, source).result !== source } catch { return false }
}

export function applyClientFile(plan: ClientFilePlan): string {
  const { client, name, mode, en } = plan
  let path = plan.path
  const t = (zh: string, english: string) => en ? english : zh
  let phase: 'io' | 'format' = 'io', source = ''
  try {
    path = configPath(plan)
    const label = client + ' / ' + name + ' → ' + path
    const before = snapshot(path)
    phase = 'format'
    source = before?.toString('utf8') ?? ''
    if (before && !Buffer.from(source).equals(before)) throw new EditRefusal('format')
    const { result: next, preview } = prepareSettingsEdit(plan, source)
    const status = next === source
      ? mode === 'remove' ? t('条目不存在，未修改', 'Entry absent, no changes') : t('已匹配，未修改', 'Already configured, no changes')
      : t('将添加', 'Would add')
    if (mode === 'dry-run') return preview + '\n\n' + t('预览', 'Dry run') + ' · ' + status + ' · ' + label
    const grant = client === 'zeroclaw' && mode === 'write' ? zeroClawGrant(name, t) : ''
    const notice = mode === 'write' ? [plan.warning, retirementNotice(client, t)].filter(Boolean).join('\n') : ''
    if (next === source) return [status + ' · ' + label, grant, notice].filter(Boolean).join('\n')
    phase = 'io'
    const backup = save({ ...plan, path }, before, next)
    const action = mode === 'remove' ? t('已移除', 'Removed') : t('已添加', 'Added')
    const reload = client === 'zeroclaw'
      ? grant || t(`请手工清理 mcp_bundles 中对 ${name} 的引用，再重开会话。`,
        `Manually clear any references to ${name} in mcp_bundles, then restart the session.`)
      : mode === 'remove' ? t('请重新加载客户端。', 'Reload the client.')
        : t(`下一步：完全退出 ${MCP_CLIENTS[client]} 再打开，让它调用一次 bridge_health。`,
          `Next: quit ${MCP_CLIENTS[client]} completely, reopen it and have it call bridge_health once.`)
    return [action + ' · ' + label, ...(backup ? [t('备份', 'Backup') + ' · ' + backup] : []), reload,
      ...(notice ? [notice] : [])].join('\n')
  } catch (err) {
    // Never echo the existing file, parser excerpts or environment variables on errors.
    const reason = err instanceof EditRefusal ? err.message : phase
    // Nor a name of the user's own.
    const entry = name === 'dsh-bridge' ? name : originalName(t)
    if (reason === 'codex-tools') {
      throw Error(t('已保留 Codex 的工具授权和服务配置。', 'Codex tool approvals and server settings were left intact.') +
        ' ' + codexRemoval(entry, t))
    }
    if (reason === 'codewhale-keys') {
      throw Error(t('Codewhale 无法同时读取 servers 和 mcpServers。文件未修改，请先手动合并到一个键下。',
        'Codewhale cannot read both servers and mcpServers. File unchanged. Merge the two maps under one key first.'))
    }
    if (reason === 'junie-timeout') {
      const field = `"timeout": ${executionSeconds * 1000}`
      throw Error(t(`同名旧条目缺少 timeout，文件未修改。请保留原参数，先用 --client jetbrains-ai --remove 移除，再用 --write 添加，或手动补上 ${field}。`,
        `The same-name legacy entry is missing timeout. File unchanged. Keep the original options, run --client jetbrains-ai --remove and then --write, or add ${field} manually.`))
    }
    if (reason === 'missing-parent') throw Error(t(
      '--config 指定的文件所在目录不存在。请先用 mkdir "<目录路径>" 建好这个目录，再重试。',
      'The directory for the file specified by --config does not exist. Create it with mkdir "<directory path>" and try again.'))
    if (reason === 'path' && client === 'continue' && /\.ya?ml$/i.test(path)) {
      throw Error(continueYamlHint(en))
    }
    const detail = {
      'mimo-files': t('同一目录下同时存在 mimocode.json 和 mimocode.jsonc，未修改文件。请先手动合并，只保留一份。',
        'Both mimocode.json and mimocode.jsonc exist in this directory. No files changed. Merge them manually and keep just one.'),
      path: t('请指定格式匹配的本机普通配置文件，路径不能经过链接。', 'Use a regular local config file with the matching extension and no links.'),
      io: t('文件操作失败，请检查父目录、权限和同名临时文件。', 'File operation failed. Check the parent directory, permissions and temporary file.'),
      changed: t('文件已被其他程序更改，请重新预览。', 'The file changed. Preview it again.'),
      conflict: t('同名条目与本桥配置不完全一致。换过 Node 或连接器的位置也会这样。',
        'A same-name entry does not exactly match this bridge configuration. This also happens when Node or the connector has moved.'),
      disabled: t('请先手工确认并在 ZeroClaw 的 [mcp] 下设置 enabled = true。', 'Review and enable MCP in ZeroClaw manually first with enabled = true under [mcp].'),
      jsonc: t('文件含 JSONC 注释或尾逗号，自动写入会丢失这些内容。文件未修改。',
        'This file contains JSONC comments or trailing commas. Automatic editing would discard them. File unchanged.'),
      format: t('格式无效或无法安全保留原配置。', 'Invalid or unsupported syntax. Existing settings cannot be safely preserved.'),
    }[reason]
    const limit = callLimits[client]
    if (reason === 'conflict' && mode !== 'remove' && limit && removable(plan, source)) {
      const setting = limitSetting(client, limit)
      throw Error(t(`这个条目是旧版添加的，缺少 ${setting}，文件未修改。请用相同的参数，先换成 --remove 运行一次，再用 --write 添加。`,
        `An earlier version added this entry without ${setting}. File unchanged. Keep the original options, run once with --remove instead, then add it with --write.`))
    }
    if (reason === 'conflict' && client === 'junie-cli') throw Error(detail + ' ' + junieMigration(t))
    if (reason === 'conflict' && mode === 'remove') {
      throw Error(t('同名条目是用另一个 Node、另一处连接器或其他参数加的，文件未修改。请换成条目里写的 Node 和参数再运行，',
        'The same-name entry does not exactly match. It was added with another Node, connector folder or options. File unchanged. Run this again with the Node and options shown in the entry, ') +
        (client === 'codex' ? t('或手工移除。', 'or remove it manually. ') + codexRemoval(entry, t)
          : t(`或手工删掉文件里的 ${entry}。`, `or delete ${entry} from the file manually.`)))
    }
    const advice = t('去掉 --config 和操作选项，按预览手工合并或移除。',
        'Omit --config and the action, then merge or remove manually using the preview.')
    throw Error(detail + ' ' + (reason === 'conflict' ? pairingChange(t) + ' ' : '') + advice)
  }
}

/** Atomic backup + replace using the same link-free path and snapshot guards as `applyClientFile`. */
export function saveClientConfigFile(plan: ClientFilePlan, before: Buffer | undefined, after: string): string | undefined {
  const path = configPath(plan)
  return save({ ...plan, path }, before, after)
}
