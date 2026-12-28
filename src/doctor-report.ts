/**
 * A troubleshooting report that is safe to paste into a public issue.
 * Rebuild paths from fixed tokens and number profiles instead of exposing their directory names.
 * Nothing here starts a process, opens a connection or takes a lock.
 */
import { randomBytes, randomUUID } from 'node:crypto'
import { closeSync, existsSync, fsyncSync, linkSync, lstatSync, openSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { MCP_CLIENTS, type McpClient } from './client-catalog.ts'
import { createClientConfigController, resolvePanelDshHome } from './client-config-panel.ts'
import type { InstalledClient } from './client-installed.ts'
import { isNetworkPath } from './client-locations.ts'
import type { CliLocale } from './cli-i18n.ts'
import { listDeviceProfiles, selectInstalledConnector } from './device-maintenance.ts'
import { clientReport, scanInstalledClients } from './doctor-clients.ts'
import { defaultDshHome, hasWindowsAlias } from './dsh-home.ts'
import { CONNECTOR_VERSION, diagnose, hostEvidence, type Diagnostics, type HostEvidence } from './health-report.ts'
import { hasUnreadableDeviceRecord, loadDevice } from './remembered-device.ts'

export type DoctorReportOptions = {
  home: string
  ids?: readonly McpClient[]
  /** From `detectedClients`. */
  detected: readonly InstalledClient[]
  profileNames?: boolean
  locale: CliLocale
  /** The status code and next step doctor already uses for this evidence, in the report language. */
  view: (diagnostics: Diagnostics, remembered: boolean) => { state: string; next: string }
  /** The same report also carries a live connection check, and whether that check reached DSH. */
  live?: { connected: boolean }
}

const peerDirectory = () => join(homedir(), '.harness-bridge', 'peers')

// Version fields on disk accept loose text. Print a release number only.
export function shownVersion(version: string | undefined): string | null {
  return typeof version === 'string' && /^\d{1,3}\.\d{1,3}\.\d{1,3}(?:-(?:dev|alpha|beta|rc)[.\d]{0,6})?$/.test(version) ? version : null
}

function hostSection(home: string, granted: boolean, { locale, view, live }: DoctorReportOptions) {
  const evidence: HostEvidence = isNetworkPath(home) ? { status: 'unreadable' } : hostEvidence(home)
  const { status } = evidence
  const diagnostics = diagnose({ host: evidence })
  let { state: code, next } = view(diagnostics, granted)
  // Local evidence alone never opens the link, so an existing grant is neither confirmed nor missing.
  if (live?.connected && ['absent', 'exited'].includes(status)) {
    code = 'other_home'
    next = locale === 'en' ? 'The connected DSH uses another data folder. Pass that folder with --dsh-home and create the report again.'
      : '已连上的 DSH 用的是另一个数据目录。用 --dsh-home 指定那个目录，再生成一次报告。'
  } else if (live && code === 'unpaired') {
    code = 'link_tested'
    next = locale === 'en' ? 'Follow the connection diagnostics in this report.' : '以本报告里的连接诊断为准。'
  } else if (granted && code === 'unpaired') {
    code = 'link_untested'
    next = locale === 'en' ? 'Run node doctor.mjs --remembered to test the connection.' : '运行 node doctor.mjs --remembered 检查连接。'
  }
  return {
    // No record only means that Bridge never loaded from this folder. DSH itself may be open.
    running: status === 'exited' ? 'no' : ['absent', 'unverified', 'unreadable'].includes(status) ? 'unknown' : 'yes',
    activation: status, version: shownVersion(evidence.version), smartFlash: evidence.flashAvailable ?? null,
    state: diagnostics.state, code, next,
  }
}

function grantSection(home: string, profileNames?: boolean) {
  const dir = join(home, 'state', 'harness-bridge')
  let profiles: ReturnType<typeof listDeviceProfiles> | undefined
  if (!isNetworkPath(home)) try { profiles = listDeviceProfiles(dir) } catch { /* counts stay null */ }
  const broken = profiles?.filter(p => p.unreadable).length ?? null
  return {
    remembered: !isNetworkPath(home) && loadDevice(dir) !== undefined,
    defaultBroken: !isNetworkPath(home) && hasUnreadableDeviceRecord(dir),
    namedProfiles: profiles && broken !== null ? profiles.length - broken : null,
    brokenProfiles: broken,
    ...(profileNames && profiles ? { profiles: profiles.map((p, i) => ({ name: 'profile-' + (i + 1), broken: p.unreadable === true })) } : {}),
  }
}

// doctor --clients explains each issue in prose. Reports carry only these codes, matched on its English text.
const reasonCodes: readonly (readonly [RegExp, string])[] = [
  [/has a disabled Bridge entry/, 'disabled'],
  [/set lifecycle to "keep-alive"/, 'lifecycle'],
  [/[Ss]et (?:(?:timeout|toolTimeout|toolTimeoutMs|requestTimeoutMs|env\.RUN_MCP_TIMEOUT_MS):|tool_timeout_secs? =) "?\d+/, 'timeout'],
  [/cuts the launch command at spaces/, 'path_spaces'],
  [/file format and read permissions manually/, 'unreadable'],
  [/Check which settings file it really uses/, 'moved_location'],
  [/Both mimocode\.json and mimocode\.jsonc/, 'duplicate_config'],
  [/uses only one key, servers or mcpServers/, 'mixed_keys'],
  [/Claude Code ignores mcpServers here|Only the CLI reads this file|The CLI prefers/, 'wrong_location'],
  [/Read-only guide/, 'manual_check'],
  [/Migrate any services from|this old location|this old file|The new Void does not read this file/, 'legacy_location'],
  [/approve the file contents/, 'project_approval'],
  [/share the same configuration file|is the Auggie CLI configuration/, 'shared_file'],
  [/shut down on \d|actively maintained since \d|is no longer maintained/, 'retired'],
]

function clientSection(ids?: readonly McpClient[]) {
  const counts = { config_visible: 0, disabled: 0, manual_only: 0, unknown: 0, not_found: 0 }
  const { clients } = clientReport('en', ids)
  const listed = clients.flatMap(({ id, status: found, visibleAt, unknownAt, advice }) => {
    const off = visibleAt.length > 0 && visibleAt.every(file => advice.some(a => a.startsWith(file + ' has a disabled Bridge entry')))
    const status = (found === 'not_configured' ? 'not_found' : off ? 'disabled' : found) as keyof typeof counts
    counts[status]++
    const reasons = advice.map(text => reasonCodes.find(([pattern]) => pattern.test(text))?.[1] ?? 'other')
    // An entry where the tool does not look explains why it finds none.
    if (status === 'not_found' && !ids && !reasons.some(code => ['moved_location', 'legacy_location', 'wrong_location'].includes(code))) return []
    // Paths are the unexpanded tokens of client-locations.ts, such as ~/.claude.json or $CODEX_HOME/config.toml.
    return [{ id, status, paths: [...visibleAt, ...unknownAt], advice: advice.length, reasons: [...new Set(reasons)] }]
  })
  return { checked: clients.length, counts, listed }
}

/** The tools found on this computer and the state the owner's panel shows for each. Read-only. */
export async function detectedClients(home: string, ids?: readonly McpClient[]): Promise<InstalledClient[]> {
  const deviceDir = join(home, 'state', 'harness-bridge')
  const beside = join(import.meta.dirname, 'dsh-bridge.mjs')
  const connector = (isNetworkPath(home) ? undefined : selectInstalledConnector({ deviceDir })?.entry) ?? (existsSync(beside) ? beside : undefined)
  const { canUpdate } = createClientConfigController({ markKey: randomBytes(32),
    resolveRuntime: () => ({ connectorCliPath: connector, connectorNodePath: process.execPath, ...resolvePanelDshHome(deviceDir) }) })
  return (await scanInstalledClients({ connector, canUpdate })).filter(({ id }) => !ids || ids.includes(id))
}

function peerSection(): { status: 'configured' | 'not_configured' | 'unavailable'; pairs: number | null; pendingRevocations: number | null } {
  const none = { status: 'not_configured', pairs: 0, pendingRevocations: 0 } as const
  const unavailable = { status: 'unavailable', pairs: null, pendingRevocations: null } as const
  const dir = peerDirectory(), path = join(dir, 'pair.sqlite')
  const look = (file: string) => lstatSync(file, { throwIfNoEntry: false })
  let db: import('node:sqlite').DatabaseSync | undefined
  if (isNetworkPath(dir)) return unavailable
  try {
    const folder = look(dir), file = look(path)
    if (!folder) return none
    if (!folder.isDirectory()) return unavailable
    if (!file) return none
    // immutable=1 takes no lock and creates no file. It also skips a journal, so a database in use is left alone.
    if (!file.isFile() || file.nlink !== 1 || ['-journal', '-wal', '-shm'].some(suffix => look(path + suffix))) return unavailable
    if (!file.size) return none
    const { DatabaseSync } = process.getBuiltinModule('node:sqlite')
    const open = db = new DatabaseSync(pathToFileURL(path).href + '?immutable=1', { readOnly: true })
    const count = (sql: string) => Number(open.prepare(sql).get()!.n)
    const pairs = count('SELECT count(*) AS n FROM pairing')
    const pendingRevocations = count('SELECT count(*) AS n FROM grants WHERE pending <> 0')
    return { status: pairs ? 'configured' : 'not_configured', pairs, pendingRevocations }
  } catch { return unavailable } finally { db?.close() }
}

export function doctorReport(options: DoctorReportOptions) {
  const { home, ids, detected, profileNames, locale } = options
  const grants = grantSection(home, profileNames)
  return {
    format: 'dsh-bridge.doctor-report/1',
    notice: locale === 'en'
      ? 'This report is automatically redacted. It contains no keys, session IDs, chat text or local usernames. Please still review it before posting an issue.'
      : '此报告已自动脱敏，不含密钥、会话 ID、聊天正文与本机用户名，提交 Issue 前仍建议人工复查。',
    generatedAt: new Date().toISOString(),
    environment: {
      bridge: shownVersion(CONNECTOR_VERSION) ?? 'dev', node: process.versions.node, platform: process.platform, arch: process.arch,
      dshHome: home === defaultDshHome({}) ? '<HOME>/.dsh' : '<DSH_HOME>', dshHomeFound: !isNetworkPath(home) && existsSync(home),
    },
    host: hostSection(home, grants.remembered || !!grants.namedProfiles, options),
    grants,
    clients: { ...clientSection(ids), detected },
    peers: peerSection(),
  }
}

export function formatDoctorReport(report: ReturnType<typeof doctorReport>, locale: CliLocale): string {
  const t = (zh: string, en: string) => locale === 'en' ? en : zh
  const { environment: e, host, grants, clients, peers } = report
  const line = (zh: string, en: string, value: string) => `- ${t(zh + '：', en + ': ')}${value}`
  const code = (value: string) => '`' + value + '`'
  const count = (value: number | null) => value === null ? t('无法读取', 'unavailable') : String(value)
  const yes = (value: boolean | null) => value === null ? t('未确认', 'unconfirmed') : value ? t('是', 'yes') : t('否', 'no')
  const c = clients.counts
  const states = { configured: t('已配置', 'set up'), outdated: t('要更新', 'outdated'), check: t('需检查', 'needs a check'),
    installed: t('已装未配置', 'installed, not set up') }
  return [
    t('# Harness Bridge 排障报告', '# Harness Bridge troubleshooting report'), '',
    '> ' + report.notice, '',
    t('## 运行环境', '## Environment'), '',
    line('Bridge 版本', 'Bridge version', code(e.bridge)),
    line('Node 版本', 'Node version', code(e.node)),
    line('系统', 'System', code(e.platform + ' ' + e.arch)),
    line('DSH 数据目录', 'DSH data folder', code(e.dshHome) +
      (e.dshHome === '<DSH_HOME>' ? t('（自定义）', ' (custom)') : '') + (e.dshHomeFound ? '' : t('（不存在）', ' (not found)'))),
    line('生成时间（UTC）', 'Generated (UTC)', report.generatedAt), '',
    t('## DSH 与连接', '## DSH and connection'), '',
    line('DSH 正在运行', 'DSH running', yes(host.running === 'unknown' ? null : host.running === 'yes') + ' · ' + code(host.activation)),
    line('DSH 内的 Bridge 版本', 'Bridge version in DSH', host.version ? code(host.version) : t('未知', 'unknown')),
    line('Smart Flash 可用', 'Smart Flash available', yes(host.smartFlash)),
    line('诊断状态码', 'Status code', code(host.code) + ' · ' + code(host.state)),
    line('已记住本机授权', 'Remembered on this computer', yes(grants.remembered) +
      (grants.defaultBroken ? t('（记录损坏）', ' (record damaged)') : '')),
    line('独立授权', 'Named profiles', t(`有效 ${count(grants.namedProfiles)}，损坏 ${count(grants.brokenProfiles)}`,
      `${count(grants.namedProfiles)} valid, ${count(grants.brokenProfiles)} damaged`)),
    ...(grants.profiles ?? []).map(p => '  - ' + code(p.name) + (p.broken ? t('（损坏）', ' (damaged)') : '')),
    line('下一步', 'Next', host.next), '',
    t('## 客户端配置', '## Client configuration'), '',
    t(`已检查 ${clients.checked} 款。只看配置文件，未检查安装或连接。`,
      `${clients.checked} checked. Config files only. Installation and connectivity are untested.`), '',
    t(`配置可见 ${c.config_visible} · 已停用 ${c.disabled} · 仅手动支持 ${c.manual_only} · 无法判断 ${c.unknown} · 未找到 ${c.not_found}`,
      `Config visible ${c.config_visible} · Disabled ${c.disabled} · Manual setup only ${c.manual_only} · Unknown ${c.unknown} · Not found ${c.not_found}`), '',
    t('以上按工具计数：几款工具会读同一个项目文件时，每款都算。', 'Counted per client: a project file that several clients read counts for each of them.'), '',
    t('本机检测到的客户端（按用户配置文件和文件夹判断，和面板一致）：', 'Clients found on this computer (from user settings files and folders, as in the panel): ')
      + (clients.detected.map(({ id, state }) => MCP_CLIENTS[id] + ' ' + states[state]).join(' · ') || t('无', 'none')), '',
    ...(clients.listed.length ? [
      t('| 客户端 | 状态 | 位置 | 建议数 | 原因码 |', '| Client | Status | Location | Notes | Reason codes |'),
      '| --- | --- | --- | --- | --- |',
      ...clients.listed.map(row => `| ${[code(row.id), code(row.status), row.paths.map(code).join(', ') || '-', row.advice,
        row.reasons.map(code).join(', ') || '-'].join(' | ')} |`), ''] : []),
    t('## 本机互桥', '## Local peer bridge'), '',
    line('状态', 'Status', code(peers.status)),
    line('配对数', 'Pairs', count(peers.pairs)),
    line('待核销撤权数', 'Pending revocations', count(peers.pendingRevocations)),
  ].join('\n')
}

/** Compare folders by identity, so links, letter case and Windows short names cannot hide one. */
function isProtected(folder: string, home: string): boolean {
  const homes = [home, defaultDshHome(), defaultDshHome({})]
  const roots = [...homes, ...homes.map(dir => join(dir, 'state', 'harness-bridge')), peerDirectory(), dirname(peerDirectory())]
    .flatMap(dir => (isNetworkPath(dir) ? undefined : statSync(dir, { bigint: true, throwIfNoEntry: false })) ?? [])
  for (let dir = folder; ; dir = dirname(dir)) {
    const st = statSync(dir, { bigint: true, throwIfNoEntry: false })
    if (st && roots.some(root => root.dev === st.dev && root.ino === st.ino)) return true
    if (dirname(dir) === dir) return false
  }
}

/** Write a new file in one step. Never replace a file or write near DSH or peer records.
 * Without text, only check the path, so a bad name is refused before anyone has to confirm a pairing code. */
export function saveDoctorReport(out: string, text: string | undefined, home: string, locale: CliLocale) {
  const t = (zh: string, en: string) => locale === 'en' ? en : zh
  const refused = (summary: string, next: string) => ({ saved: false, state: 'report_refused', stage: 'report', summary, next })
  const taken = () => refused(t('同名文件已存在，没有覆盖。', 'That file already exists and was not replaced.'), t('请换一个新文件名。', 'Choose a new file name.'))
  const path = resolve(out), name = basename(path)
  if (isNetworkPath(path) || !/\.(?:md|txt|json)$/i.test(name) || /paired-device|[:*?]/i.test(name) || hasWindowsAlias(name)) {
    return refused(t('不能使用这个报告文件名。', 'This report file name is not allowed.'),
      t('请用本机上的 .md、.txt 或 .json 新文件，例如 --out doctor-report.md。', 'Use a new local .md, .txt or .json file, for example --out doctor-report.md.'))
  }
  try {
    const rawFolder = dirname(path)
    const folder = realpathSync.native(rawFolder)
    if (isNetworkPath(folder) || isProtected(rawFolder, home) || isProtected(folder, home)) {
      return refused(t('不能把报告写进 DSH 或互桥的数据目录。', 'Reports cannot be saved inside DSH or peer data folders.'),
        t('请换一个普通文件夹。', 'Choose an ordinary folder.'))
    }
    if (text === undefined) return lstatSync(join(folder, name), { throwIfNoEntry: false }) && taken()
    const stage = join(folder, '.dsh-bridge-report-' + randomUUID() + '.tmp')
    try {
      const fd = openSync(stage, 'wx', 0o600)
      try { writeFileSync(fd, text, 'utf8'); fsyncSync(fd) } finally { closeSync(fd) }
      // Unlike rename, link fails if the name is taken, including by a dangling link.
      linkSync(stage, join(folder, name))
    } finally { rmSync(stage, { force: true, maxRetries: 3 }) }
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EEXIST'
      ? taken()
      : refused(t('未能写入报告。', 'The report could not be saved.'), t('请确认文件夹存在并可写入。', 'Check that the folder exists and is writable.'))
  }
  return { saved: true, state: 'report_saved', stage: 'report', summary: t('排障报告已保存。', 'Troubleshooting report saved.'),
    next: t('请先看一遍内容，再贴到 GitHub Issue。', 'Review it before posting it in a GitHub issue.') }
}
