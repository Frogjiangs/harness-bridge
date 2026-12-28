/**
 * Pure, zero-dependency localization helper for the connector (what `mcp.ts` answers an assistant) and for
 * the diagnostic and local maintenance scripts (`doctor.mjs`, `owner-device.mjs`).
 *
 * - Speaks Chinese on a Chinese system and English on any other. Chinese strings
 *   are returned untouched, byte for byte.
 * - Supports `--lang en|zh` (and `--lang=en|zh`) plus `HB_LANG=en|zh`, which come first.
 * - Erasable TypeScript syntax only with zero runtime imports so plain Node 24
 *   and esbuild connector bundles can import it directly.
 */

export type CliLocale = 'zh' | 'en'

/** Normalize a raw locale token (e.g. `'en'`, `'en-US'`, `'zh-CN'`) to `'en' | 'zh'`. */
export function normalizeCliLocale(value: unknown): CliLocale | undefined {
  if (typeof value !== 'string') return undefined
  const normalized = value.trim().toLowerCase()
  if (!normalized) return undefined
  if (normalized === 'en' || normalized.startsWith('en-') || normalized.startsWith('en_')) return 'en'
  if (normalized === 'zh' || normalized.startsWith('zh-') || normalized.startsWith('zh_')) return 'zh'
  return undefined
}

/**
 * The system's language, for a command nobody gave one: Chinese if it is Chinese, English for anything else or nothing.
 * - Linux and macOS: `LC_ALL`, `LC_MESSAGES`, `LANG`, the first that is set decides, `C` too. The macOS Terminal sets `LANG` itself.
 * - Windows rarely sets those (Git Bash does). Node's `Intl` then reports the user's own Windows locale.
 */
export function systemCliLocale(
  env: Readonly<Record<string, string | undefined>> = typeof process !== 'undefined' ? process.env : {},
): CliLocale {
  const named = [env.LC_ALL, env.LC_MESSAGES, env.LANG].find(value => value?.trim())
  if (named) return normalizeCliLocale(named) ?? 'en'
  try { return normalizeCliLocale(Intl.DateTimeFormat().resolvedOptions().locale) ?? 'en' } catch { return 'en' }
}

/**
 * Resolve CLI locale from argv (`--lang en|zh` / `--lang=en|zh`) and env (`HB_LANG`).
 * Explicit CLI `--lang` overrides `HB_LANG`; without either it follows the system.
 */
export function resolveCliLocale(
  args: readonly string[] = [],
  env: Readonly<Record<string, string | undefined>> = typeof process !== 'undefined' ? process.env : {},
): CliLocale {
  let cliLocale: CliLocale | undefined
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (arg === '--') break
    if (arg === '--lang') {
      const next = i + 1 < args.length ? args[i + 1] : undefined
      const parsed = normalizeCliLocale(next)
      if (parsed) cliLocale = parsed
      if (next !== undefined && !next.startsWith('-')) i++
      continue
    }
    if (typeof arg === 'string' && arg.startsWith('--lang=')) {
      const parsed = normalizeCliLocale(arg.slice('--lang='.length))
      if (parsed) cliLocale = parsed
    }
  }
  if (cliLocale) return cliLocale
  return normalizeCliLocale(env.HB_LANG) ?? systemCliLocale(env)
}

const UPGRADE_PLUGIN_ZH = 'DSH 里的桥比当前连接器旧，请用户升级 DSH 里的桥；如果是特意退回旧版，可以忽略这条提醒。'
const UPGRADE_PLUGIN_EN = 'Bridge in DSH is older than this connector; the user should update it. After a deliberate rollback, ignore this reminder.'

const UPGRADE_CONNECTOR_ZH = 'DSH 的桥已经更新，请用户重开这个对话来用上新版。如果仍提示旧版，请用户在 DSH 面板的「连接其他编程工具」里重新添加一次。'
const UPGRADE_CONNECTOR_EN = 'Bridge in DSH has been updated. The user should reopen this conversation to use the new version. If this warning remains, the user should add the tool again under "Connect another coding tool" in the DSH panel.'

/** Sentences of protocol.ts, repeated because this file has no imports. */
const FLASH_OUTDATED = '桥暂不派单：请用户把 Smart Flash 升级到 0.6.13 或更新；已是新版就重开 DSH。'
const FLASH_OUTDATED_EN = 'The bridge is not sending jobs. The user should update Smart Flash to 0.6.13 or later, or restart DSH if it is already up to date.'
const BRIDGE_OUTDATED = 'DSH 里的 Bridge 是旧版，没有确认任务只用订阅额度，可能扣官方余额，桥先不派单：请用户升级 DSH 里的 Bridge 和 Smart Flash。'
const BRIDGE_OUTDATED_EN = 'Bridge in DSH is an older version and has not confirmed that jobs use subscription quota only, so a job could be charged to official balance. The bridge is not sending jobs. The user should update Bridge and Smart Flash in DSH.'

/** health-report.ts builds three tips on each of these. */
const COMES_BACK = '连不上 DSH，多半是没打开或还在启动。请用户打开 DSH Desktop，已记住的授权会自动接上，不用重新配对。DSH 已经开着的话，请在原会话的「桥接」里确认桥接没有停用。'
const COMES_BACK_EN = 'Cannot reach DSH; it is probably closed or still starting. The user should open DSH Desktop; the remembered authorization then reconnects by itself, without pairing again. If DSH is already open, the user should check under "Bridge" in the original session that the bridge is not disabled.'
const PEERS_FULL = 'DSH 端的连接位已满，这个 T3 对话连不上。请用户关掉几个不用的 T3 对话后再试，不用重新配对。'
const PEERS_FULL_EN = 'DSH connection slots are full, so this T3 chat cannot connect. The user should close a few unused T3 chats. Then try again; no new pairing is needed.'

const REVIEW_SUFFIX_RE = /另有 (\d+) 个工作会话待核实，接着问旧会话前先请用户核实。$/

export const DOCTOR_HELP_ZH = `用法：node doctor.mjs [--remembered | DSH完整连接名] [--status 原任务号] [--json] [--lang zh|en]
      node doctor.mjs [--remembered | DSH完整连接名] --status 原任务号 --result [--lang zh|en]
      node doctor.mjs DSH完整连接名 --hold [--lang zh|en]
      node doctor.mjs --clients [--detected] [--client <ID或别名>] [--json] [--lang zh|en]
      node doctor.mjs --report [--remembered | DSH完整连接名] [--status 原任务号] [--out 新文件] [--client <ID或别名>] [--dsh-home <目录>] [--include-profile-names] [--json] [--lang zh|en]

不带参数：只检查 MCP、工具、健康和连接，不发单（需用 DSH 自带 Node 24，按需设置 DSH_HOME）。
--clients 只读检查用户和当前目录的常用配置位置，不启动客户端或连接 DSH。请在项目根目录运行。
加 --detected 只显示本机或当前项目已配置、已检测到或需处理的客户端。
用 --client claude,pi,hermes 筛选，也可重复传入 --client。用 node dsh-bridge.mjs init --list 查看 ID 和别名。
junie 现指 Junie CLI，与 jetbrains-ai 共用配置文件。Command Code 仅提供手动检查指引。
配置可见仅表示找到了桥接条目，不代表客户端已安装或可连接。退出码 0 表示检查完成，各项状态见输出。
--report 生成可贴到 GitHub Issue 的脱敏排障报告，默认只读本机文件，不启动连接器或联网。请在项目根目录运行。
加 --remembered 或完整连接名才会连接 DSH，附上连接诊断。再加 --status 原任务号可附上任务时间线。
--out 把报告写入新的 .md、.txt 或 .json 文件，不覆盖已有文件。--dsh-home 指定 DSH 数据目录。独立授权默认只计数，加 --include-profile-names 可按匿名编号列出每条授权的状态。
--remembered：使用本人已记住的主会话，不输入连接名或配对码；只查状态，不重发。
--status：查询原任务的状态和时间线。--result：单独在终端查看有权读取的结果。
--hold：stdin/stdout 用于只读 MCP，stderr 接终端核对配对码（默认最多等待 55 秒）；关闭输入即断开。
--json：输出 JSON；用法错误在 --json 下也输出 JSON。
--lang zh|en：设置输出语言（也可设环境变量 HB_LANG=zh|en；都没有时跟随系统语言，--lang 优先）。
退出码：0 正常；1 诊断出问题或 Node 版本过低；2 参数用法错误。`

const DOCTOR_HELP_EN = `Usage: node doctor.mjs [--remembered | <DSH full connection name>] [--status <original job ID>] [--json] [--lang en|zh]
       node doctor.mjs [--remembered | <DSH full connection name>] --status <original job ID> --result [--lang en|zh]
       node doctor.mjs <DSH full connection name> --hold [--lang en|zh]
       node doctor.mjs --clients [--detected] [--client <ID-or-alias>] [--json] [--lang en|zh]
       node doctor.mjs --report [--remembered | <DSH full connection name>] [--status <original job ID>] [--out <new file>] [--client <ID-or-alias>] [--dsh-home <dir>] [--include-profile-names] [--json] [--lang en|zh]

No arguments: checks MCP, tools, health, and connection only without submitting jobs (use DSH's bundled Node 24; set DSH_HOME if needed).
--clients runs a read-only check of common user and project config files without starting clients or contacting DSH. Run from the project root.
Add --detected to show only clients configured, detected, or needing attention on this machine or project.
Filter with --client claude,pi,hermes or repeat --client. Run node dsh-bridge.mjs init --list for IDs and aliases.
junie now selects Junie CLI, which shares a config file with jetbrains-ai. Check Command Code manually using the instructions provided.
Config visible means a Bridge entry was found. Installation and connectivity are untested. Exit code 0 means the check finished. See each client for its status.
--report creates a redacted troubleshooting report for a GitHub issue. By default it only reads local files, without starting the connector or using the network. Run from the project root.
Add --remembered or a full connection name to connect to DSH and include connection diagnostics. Add --status with the original job ID to include its timeline.
--out saves the report to a new .md, .txt or .json file and never replaces an existing one. --dsh-home selects the DSH data folder. Named profiles are counted by default. Add --include-profile-names to list their status by anonymous number.
--remembered: uses your remembered main session without entering a connection name or pairing code; checks status only, never resubmits.
--status: queries the original job's status and timeline. --result: displays an authorized job result directly in an interactive terminal.
--hold: serves read-only MCP over stdin/stdout while stderr connects to the terminal for pairing code verification (default wait up to 55 seconds); closes when stdin ends.
--json: emits JSON; usage errors are also emitted as JSON with --json.
--lang en|zh (zh|en also accepted): sets output language (or set env HB_LANG=en|zh; follows the system language otherwise; --lang takes precedence).
Exit codes: 0 OK; 1 diagnostic problem or Node version too old; 2 invalid arguments.`

const OWNER_EXIT_WIN_ZH = '请在 DSH 里从「应用 → 退出」正常退出（只关窗口只是缩到托盘，缩到托盘后需从托盘菜单选「退出 DeepSeek Harness」）。'
const OWNER_EXIT_POSIX_ZH = '请在 DSH 里从「应用 → 退出」正常退出（只关窗口可能仍在托盘或后台驻留，请确认彻底退出 DeepSeek Harness）。'
const OWNER_EXIT_WIN_EN = 'Exit DSH cleanly via "App -> Quit" (closing the window only minimizes it to the tray; choose "Quit DeepSeek Harness" from the tray menu).'
const OWNER_EXIT_POSIX_EN = 'Exit DSH cleanly via "App -> Quit" (closing the window may leave it in the tray or background; make sure DeepSeek Harness has fully exited).'

const OWNER_STALE_WIN_ZH = '若在任务管理器里确认已无 DeepSeek Harness 进程，说明上次异常退出遗留了陈旧的 profiles\\desktop\\lock 锁文件，可重新打开再正常退出一次 DSH 清除锁文件后重试。'
const OWNER_STALE_POSIX_ZH = '若在活动监视器/系统监视器（或 ps）里确认已无 DeepSeek Harness 进程，说明上次异常退出遗留了陈旧的 profiles/desktop/lock 锁文件，可重新打开再正常退出一次 DSH 清除锁文件后重试。'
const OWNER_STALE_WIN_EN = 'If Task Manager confirms no DeepSeek Harness process is running, a stale profiles\\desktop\\lock file was left behind by an unclean exit; reopen DSH and quit cleanly once to clear the lock file, then retry.'
const OWNER_STALE_POSIX_EN = 'If Activity Monitor/System Monitor (or ps) confirms no DeepSeek Harness process is running, a stale profiles/desktop/lock file was left behind by an unclean exit; reopen DSH and quit cleanly once to clear the lock file, then retry.'

export function makeOwnerHelpZh(exitHint: string, homeLabel: string): string {
  return `本机授权维护与任务账本清理（仅供本机所有者执行，不会输出会话号、任务正文或密钥）

用法：
  node owner-device.mjs status [--profile <name> | --all-profiles] [--lang zh|en]
    查看是否已记住本机及发送权限。--all-profiles 列出独立桌面配置，无法读取的记录标为 unreadable。
  node owner-device.mjs remember <主会话已完成的桥接任务号> --allow-send|--read-only [--profile <name>] [--lang zh|en]
    按一笔本机主会话已完成的桥接任务登记记住本机授权（--allow-send 可发送，--read-only 只读；选项与位置参数顺序不限）。
    不要填 T3 自动新建工作会话里的任务号。
    执行前${exitHint}
  node owner-device.mjs forget [--profile <name>] [--lang zh|en]
    只撤销选中的授权，并停止它正在执行的任务。查看和撤销时可保持 DSH 运行。

独立配对：
  不指定 --profile 时，只操作 T3 默认授权。名称请用 1–32 位小写字母、数字、点、下划线或短横线，
  以字母或数字开头，不能连用点、以点结尾或使用 t3、default 和 Windows 保留名。
  例如先退出 DSH，运行 node owner-device.mjs remember <任务号> --profile cursor --read-only，
  再重开 DSH，用 --remembered --profile cursor 启动连接器。每个客户端用不同的名称。
  独立配置加 --read-only 只能检查连接状态，看不到其他客户端的任务。
  要单独撤销 Cursor，运行 node owner-device.mjs forget --profile cursor。
  卸载前先运行 node owner-device.mjs status --all-profiles，再逐个运行 node owner-device.mjs forget --profile <名称>。
  另用 node owner-device.mjs forget 撤销默认 T3。在面板里停用桥接，会清除本机所有独立桌面授权。

任务账本：
  node owner-device.mjs ledger-stats [--json] [--lang zh|en]
    只读查看任务账本统计：任务数、事件数、结果字节数、主库/WAL 大小与可复用页；不会输出任务正文或会话号。
    运行前${exitHint}
  node owner-device.mjs ledger-compact --older-than-days <正整数> [--dry-run] [--json] [--lang zh|en]
    显式按天数裁剪老终态任务的事件前缀（每个任务保留最后的事件；严格跳过活动任务和待核实 uncertain 任务，不改任务正文、结果、回执与序号）。
    必须提供 --older-than-days；未提供时拒绝执行，不会静默删除任何数据。--dry-run 只预估不写盘。
    运行前${exitHint}
  node owner-device.mjs --help [--lang zh|en]
    显示本帮助。

环境变量：
  DSH_HOME  DSH 用户数据目录（默认 ${homeLabel}），需与正在使用的 DSH 一致。
  HB_LANG   命令行输出语言（zh 或 en；默认跟随系统语言；--lang 优先）。`
}

function makeOwnerHelpEn(exitHint: string, homeLabel: string): string {
  return `Local device authorization maintenance and ledger tools (local owner only, never prints session IDs, job text, or keys)

Usage:
  node owner-device.mjs status [--profile <name> | --all-profiles] [--lang en|zh]
    Show enrollment and send permission. --all-profiles lists named Desktop profiles and flags unreadable records.
  node owner-device.mjs remember <completed main-session bridge job ID> --allow-send|--read-only [--profile <name>] [--lang en|zh]
    Enroll a remembered-device grant from a completed bridge job in your main session (--allow-send allows sending, --read-only allows viewing only; flags and positional arguments may appear in any order).
    Do not use a job ID from a worker session automatically created by T3.
    Before running: ${exitHint}
  node owner-device.mjs forget [--profile <name>] [--lang en|zh]
    Revoke only the selected grant and stop its jobs. DSH can stay open for status and forget.

Separate pairings:
  Omitting --profile selects only the default T3 grant. Use 1–32 lowercase letters, digits, dots, underscores
  or hyphens. Start with a letter or digit. Avoid consecutive or trailing dots, t3, default and Windows device names.
  For example, quit DSH and run node owner-device.mjs remember <job-id> --profile cursor --read-only.
  Reopen DSH and launch the connector with --remembered --profile cursor. Use a different name for each client.
  A named profile with --read-only can only check connection status. It cannot see other clients' jobs.
  To revoke Cursor alone, run node owner-device.mjs forget --profile cursor.
  Before uninstalling, run node owner-device.mjs status --all-profiles and then node owner-device.mjs forget --profile <name> for each entry.
  Run node owner-device.mjs forget for default T3. Disabling the bridge in the panel clears all named Desktop grants on this computer.

Ledger:
  node owner-device.mjs ledger-stats [--json] [--lang en|zh]
    Read-only ledger statistics: job counts, event rows, result bytes, main database/WAL sizes, and reusable pages; never prints job text or session IDs.
    Before running: ${exitHint}
  node owner-device.mjs ledger-compact --older-than-days <positive integer> [--dry-run] [--json] [--lang en|zh]
    Explicitly trim old terminal-event prefixes older than the given number of days (keeps each job's latest event; skips active and unreviewed uncertain jobs; never changes job text, results, receipts, or sequence numbers).
    --older-than-days is required; omitting it refuses to run and deletes nothing. --dry-run estimates only and writes nothing.
    Before running: ${exitHint}
  node owner-device.mjs --help [--lang en|zh]
    Show this help.

Environment variables:
  DSH_HOME  DSH user data directory (default ${homeLabel}); must match the DSH instance you use.
  HB_LANG   CLI output language (en or zh; follows the system language by default; overridden by --lang).`
}

/** Peer commands share stable machine codes. Only operator-facing copy changes with locale. */
export const peerCliMessages = {
  HELP: ['本机互桥默认关闭。每对工具共用一个私有目录，只有 serve 会持续接单。', 'Local bridging is off by default. Share one private directory per pair. Only serve keeps accepting tasks.'],
  SETUP: ['配对时本机编号默认为 local。out 允许本机发给对端，in 允许反向发送。接收时用对端编号作 --instance，发送方编号作 --peer。', 'Pairing defaults to local as your ID. Use out to send to the peer, in for the reverse. On the receiver, pass the receiver ID as --instance and the sender ID as --peer.'],
  POLICY: ['工作目录默认是当前目录。只用可信且已限制为只读的本机程序，先核实费用来源。按量计费只可登记。', 'The workspace defaults to the current directory. Use a trusted local program configured for read-only access. Verify billing first. Pay-as-you-go can only be recorded.'],
  WINDOWS: ['Windows 上请先核实目录仅本人可访问，再加 --private-dir-verified。', 'On Windows, verify that only you can access the directory before adding --private-dir-verified.'],
  INVALID_ARGS: ['参数有误，请运行 node dsh-bridge.mjs peer help。', 'Invalid arguments. Run node dsh-bridge.mjs peer help.'],
  UNSAFE_DIR: ['未确认目录仅本人可访问，已拒绝读取。', 'Access denied. Verify that the directory is private to your account.'],
  STATE_ERROR: ['无法安全访问互桥记录，请检查目录权限和文件。', 'Cannot access peer records safely. Check the directory permissions and files.'],
  UNPAIRED: ['尚未配对或编号不符，请核对 peer pair 的设置。', 'No matching pair. Check the IDs used with peer pair.'],
  PAIRED: ['配对已登记。请核对两端的六位数字。', 'Pair saved. Compare the six digits on both sides.'],
  CHECK_CODE: ['核对码', 'Check code'],
  PROFILE_CONFLICT: ['此方向已登记其他配置，请先撤权。', 'This direction has a different configuration. Revoke it first.'],
  EXPORT_FAILED: ['导出失败。请指定私有目录中不存在的文件。', 'Export failed. Choose a new file in the private directory.'],
  BILLING_UNVERIFIED: ['费用来源未核实。请先用 peer pair --billing 登记。', 'Billing is unverified. Set it with peer pair --billing first.'],
  PAYG: ['独立接收端不支持按量计费。', 'The standalone receiver does not support pay-as-you-go billing.'],
  OUT_DISABLED: ['未授权向该对端发送任务。', 'Sending to this peer is not authorized.'],
  IN_DISABLED: ['未授权接收该对端的任务。', 'Receiving tasks from this peer is not authorized.'],
  WORKSPACE: ['工作目录不可用或与授权不符。', 'The workspace is unavailable or outside this grant.'],
  NOT_READY: ['未找到匹配的接收端，请检查别名和接收端状态。', 'No matching receiver. Check the alias and receiver status.'],
  BUSY: ['此连接已有任务或服务在运行。', 'A task or service is already using this connection.'],
  STATUS: ['本机互桥状态', 'Local peer status'],
  PEERS: ['在线别名', 'Live aliases'],
  GRANTS: ['有效授权数', 'Active grants'],
  PENDING: ['待核销数', 'Pending revocations'],
  DRY_RUN: ['仅预览，未发送。', 'Preview only. Nothing was sent.'],
  SERVING: ['正在接收本机任务。按 Ctrl+C 退出。', 'Accepting local tasks. Press Ctrl+C to exit.'],
  CLOSED: ['接收端已关闭。', 'Receiver closed.'],
  COMPLETED: ['任务已完成。', 'Job completed.'],
  FAILED: ['任务失败，请检查接收端。', 'Task failed. Check the receiver.'],
  CANCELLED: ['已确认取消。', 'Cancellation confirmed.'],
  NEEDS_CHECK: ['待核实（未确认已停）。请先查询状态，不要重发。', 'Needs check. Stop unconfirmed. Check status first; do not resend.'],
  REVOKED: ['本地已撤权，对端已确认撤权。', 'Revoked locally. The peer confirmed revocation.'],
  REVOKE_PENDING: ['本地已即时撤权，对端待重连核销。未确认已停。', 'Revoked locally. Peer confirmation pending until reconnection. Stop unconfirmed.'],
  TARGET: ['目标', 'Target'],
  DIRECTORY: ['工作目录', 'Workspace'],
  SOURCE: ['费用来源', 'Billing source'],
  LENGTH: ['文本长度', 'Text length'],
  TRUNCATED: ['结果已截断。', 'Result truncated.'],
  CHECK_READY: ['本机互桥检查通过，可以继续。', 'Local peer check passed.'],
  CHECK_NEEDS_ACTION: ['本机互桥尚未就绪，请按以下步骤处理。', 'Local peer bridge is not ready yet. Follow the next steps below.'],
  ACP_TEMPLATE: ['独立 ACP 接入向导（仅输出示例，不写入任何用户配置）', 'Standalone ACP setup guide (example only; writes no user configuration)'],
  UX_NOTE: ['check 仅做离线只读检查（不打开端口、不新建库）；acp-template 仅打印占位路径向导，不写入用户配置。', 'check runs offline and read-only (no ports opened, no database created); acp-template prints a placeholder-path guide without writing user config.'],
} as const

const EXACT_EN: ReadonlyMap<string, string> = new Map<string, string>([
  ['当前 DeepSeek Harness 版本的接口已变化。为免影响 DSH，桥接器已安全暂停。请用户更新 Harness Bridge。',
    'The DeepSeek Harness interface has changed. The bridge has paused safely to keep DSH running. The user should update Harness Bridge.'],
  ['当前 DeepSeek Harness 版本的接口已变化。为免影响 DSH，桥接器已安全暂停。',
    'The DeepSeek Harness interface has changed. The bridge has paused safely to keep DSH running.'],
  ['请更新 Harness Bridge。', 'Please update Harness Bridge.'],
  // Smart Flash 0.6.14 route filters and queues.
  ["工作线路受限", "Work routes restricted"],
  ["当前工作线路过滤未放行任何订阅线路，请用户在 DSH 检查工作线路设置。", 'The current filter excludes all subscription routes. The user should check the work route settings in DSH.'],
  ["放行后再发单。", "Allow a route before submitting a job."],
  ["线路暂时都不可用，任务将排队等待线路恢复。", "All routes are temporarily unavailable. Jobs will stay in the queue until a route becomes available."],
  ["已有任务按原任务号查询，不要重发。", "Check existing jobs using their original job IDs. Do not resubmit them."],
  ["已连接 · 工作线路受限。", "Connected · Work routes restricted."],
  ["已连接 · 等待线路恢复。", "Connected · Waiting for a route to become available."],
  ["当前工作线路过滤未放行任何订阅线路，请用户在 DSH 检查工作线路设置。放行后再发单。", 'The current filter excludes all subscription routes. The user should check the work route settings in DSH and allow a route. Submit jobs only after that.'],
  ["线路暂时都不可用，任务将排队等待线路恢复。已有任务按原任务号查询，不要重发。", "All routes are temporarily unavailable. Jobs will stay in the queue until a route becomes available. Check existing jobs using their original job IDs. Do not resubmit them."],
  ...Object.values(peerCliMessages).map(([zh, en]): [string, string] => [zh, en]),
  ["无法确认执行端的计费方式，任务没有发出。请用户在 ACP 宿主确认使用本地或订阅模式。", 'Could not verify the billing mode of the agent, so the job was not sent. The user should confirm that the ACP host uses local or subscription mode.'],
  ["任务里不能带 DSH 会话引用，本次未提交。请删除引用，保留原会话设置再提交。", "Jobs can’t include DSH session references, so nothing was submitted. Remove the reference, keep the original session settings, and submit again."],
  ["任务里不能带 DSH 插件引用，本次未提交。请删除引用，保留原会话设置再提交。", "Jobs can’t include DSH plugin references, so nothing was submitted. Remove the reference, keep the original session settings, and submit again."],
  ["已确认停止，结果仍不明。不要重发原任务。", "Stopped; outcome remains uncertain. Do not resubmit the original job."],
  ["已确认停止，原任务结果仍不明。", "Stopped. The original job’s outcome remains uncertain."],
  // Help texts
  [DOCTOR_HELP_ZH, DOCTOR_HELP_EN],
  [makeOwnerHelpZh(OWNER_EXIT_WIN_ZH, '%USERPROFILE%\\.dsh'), makeOwnerHelpEn(OWNER_EXIT_WIN_EN, '%USERPROFILE%\\.dsh')],
  [makeOwnerHelpZh(OWNER_EXIT_POSIX_ZH, '~/.dsh'), makeOwnerHelpEn(OWNER_EXIT_POSIX_EN, '~/.dsh')],

  // Upgrade notes
  [UPGRADE_PLUGIN_ZH, UPGRADE_PLUGIN_EN],
  [UPGRADE_CONNECTOR_ZH, UPGRADE_CONNECTOR_EN],
  [FLASH_OUTDATED, FLASH_OUTDATED_EN],
  [BRIDGE_OUTDATED, BRIDGE_OUTDATED_EN],
  [`${FLASH_OUTDATED}前面的步骤可能已执行，请用户先到 DSH 核对，不要重发。`, `${FLASH_OUTDATED_EN} Earlier steps may have run. Do not resubmit. The user should check in DSH first.`],
  ['已连接 · Smart Flash 需要升级。', 'Connected · Smart Flash needs an update.'],
  ['已连接 · DSH 里的 Bridge 需要升级。', 'Connected · Bridge in DSH needs an update.'],

  // owner-device.mjs errors & status hints
  ['独立配置名无效。请使用小写名称，避开 t3、default 和系统保留名。运行 --help 查看命名规则。',
    'Invalid profile name. Use lowercase and avoid t3, default and system device names. Run --help for naming rules.'],
  ['无法安全操作此桌面配置。请核对 DSH_HOME、目录权限和授权文件。',
    'Cannot safely access this Desktop profile. Check DSH_HOME, directory permissions and the record.'],
  ['此配置已记住另一个会话或不同权限。请先撤销该配置，再重新登记。',
    'This profile already has a different session or permission. Revoke it before enrolling it again.'],
  [
    '参数不正确。请使用 status、forget、remember、ledger-stats 或 ledger-compact；运行 --help 查看完整用法。',
    'Invalid arguments. Use status, forget, remember, ledger-stats, or ledger-compact; run --help for full usage.',
  ],
  [
    '裁剪老事件必须显式提供 --older-than-days <正整数>（例如 --older-than-days 30）；未指定时不会删除任何数据。运行 --help 查看完整用法。',
    'Compacting old events requires an explicit --older-than-days <positive integer> (for example --older-than-days 30); nothing is deleted unless it is provided. Run --help for full usage.',
  ],
  [
    `DSH 仍在运行或检测到残留锁文件，不能读取或裁剪任务账本。${OWNER_EXIT_WIN_ZH}等待进程完全结束后重试。${OWNER_STALE_WIN_ZH}`,
    `DSH is still running or a leftover lock file was detected, so the job ledger cannot be inspected or compacted. ${OWNER_EXIT_WIN_EN} Wait for the process to exit completely, then try again. ${OWNER_STALE_WIN_EN}`,
  ],
  [
    `DSH 仍在运行或检测到残留锁文件，不能读取或裁剪任务账本。${OWNER_EXIT_POSIX_ZH}等待进程完全结束后重试。${OWNER_STALE_POSIX_ZH}`,
    `DSH is still running or a leftover lock file was detected, so the job ledger cannot be inspected or compacted. ${OWNER_EXIT_POSIX_EN} Wait for the process to exit completely, then try again. ${OWNER_STALE_POSIX_EN}`,
  ],
  [
    '找不到任务账本（live-desktop-jobs.sqlite）。请核对 DSH_HOME 是否指向正在使用的 DSH 用户目录（默认 %USERPROFILE%\\.dsh）；该目录下还没有桥接任务记录时也会出现此提示。',
    'Job ledger not found (live-desktop-jobs.sqlite). Check that DSH_HOME points to the DSH user directory you are using (default %USERPROFILE%\\.dsh); this message also appears when that directory has no bridge job records yet.',
  ],
  [
    '找不到任务账本（live-desktop-jobs.sqlite）。请核对 DSH_HOME 是否指向正在使用的 DSH 用户目录（默认 ~/.dsh）；该目录下还没有桥接任务记录时也会出现此提示。',
    'Job ledger not found (live-desktop-jobs.sqlite). Check that DSH_HOME points to the DSH user directory you are using (default ~/.dsh); this message also appears when that directory has no bridge job records yet.',
  ],
  [
    '无法完成账本操作（任务库不可读、结构不完整或被占用）。请确认 DSH 已退出并核对 DSH_HOME，稍后再试。',
    'Could not complete the ledger operation (the job store is unreadable, incomplete, or busy). Confirm DSH has exited, check DSH_HOME, and try again later.',
  ],
  // owner-device.mjs ledger text labels
  ['任务总数', 'Total jobs'],
  ['事件总数', 'Event rows'],
  ['结果字节数', 'Result bytes'],
  ['主库大小（字节）', 'Main database bytes'],
  ['WAL 大小（字节）', 'WAL bytes'],
  ['可复用页', 'Reusable pages'],
  ['遇到占用，提前停止；可用相同参数重试。', 'Stopped early due to contention; retry with the same arguments.'],
  [
    `DSH 仍在运行或检测到残留锁文件，不能登记本机授权。${OWNER_EXIT_WIN_ZH}等待进程完全结束后重试。${OWNER_STALE_WIN_ZH}`,
    `DSH is still running or a leftover lock file was detected, so device authorization cannot be enrolled. ${OWNER_EXIT_WIN_EN} Wait for the process to exit completely, then try again. ${OWNER_STALE_WIN_EN}`,
  ],
  [
    `DSH 仍在运行或检测到残留锁文件，不能登记本机授权。${OWNER_EXIT_POSIX_ZH}等待进程完全结束后重试。${OWNER_STALE_POSIX_ZH}`,
    `DSH is still running or a leftover lock file was detected, so device authorization cannot be enrolled. ${OWNER_EXIT_POSIX_EN} Wait for the process to exit completely, then try again. ${OWNER_STALE_POSIX_EN}`,
  ],
  [
    '找不到任务库（live-desktop-jobs.sqlite）。请核对 DSH_HOME 是否指向正在使用的 DSH 用户目录（默认 %USERPROFILE%\\.dsh），并确认该目录下已完成过至少一笔桥接任务后再重试。',
    'Job store not found (live-desktop-jobs.sqlite). Check that DSH_HOME points to the DSH user directory you are using (default %USERPROFILE%\\.dsh), and confirm at least one bridge job has completed there before retrying.',
  ],
  [
    '找不到任务库（live-desktop-jobs.sqlite）。请核对 DSH_HOME 是否指向正在使用的 DSH 用户目录（默认 ~/.dsh），并确认该目录下已完成过至少一笔桥接任务后再重试。',
    'Job store not found (live-desktop-jobs.sqlite). Check that DSH_HOME points to the DSH user directory you are using (default ~/.dsh), and confirm at least one bridge job has completed there before retrying.',
  ],
  [
    '找不到对应的已完成主会话桥接任务。请换用 DSH 主会话里状态为「已完成」的桥接任务号，确认 DSH_HOME 指向正确目录后再重试。',
    'No matching completed main-session bridge job was found. Use a bridge job ID with state "completed" from the DSH main session, verify DSH_HOME points to the right directory, and retry.',
  ],
  [
    '这个任务号属于 T3 自动新建的工作会话，不能用来登记记住本机。请改用主会话（原本启用桥接的会话）里状态为「已完成」的桥接任务号后再重试。',
    'This job ID belongs to a worker session automatically created by T3 and cannot be used to enroll a remembered device. Use a completed bridge job ID from the main session (where Bridge was enabled) and retry.',
  ],
  [
    '当前已记住另一个会话或不同权限。请先运行 forget 清除现有授权，再重新执行 remember。',
    'Another session or permission level is already remembered. Run forget first to clear the existing authorization, then run remember again.',
  ],
  [
    '无法完成本机授权维护（任务库不可读、会话号无效或旧授权文件损坏）。请核对 DSH_HOME；若旧授权文件已损坏，可先运行 status 查看原因或运行 forget 清除后再重试。',
    'Unable to complete local device authorization maintenance (unreadable job store, invalid session ID, or corrupt legacy authorization file). Verify DSH_HOME; if the old authorization file is corrupt, run status to inspect or forget to clear it before retrying.',
  ],
  [
    '旧授权文件已损坏、结构异常或位于符号链接/目录联接下。请核对文件状态，或先运行 forget 清除后再重新 remember。',
    'The existing authorization file is corrupt, malformed, or located under a symlink/junction. Check the file status, or run forget to clear it before running remember again.',
  ],
  [
    '旧授权文件已损坏、权限过宽（非 0600）或位于符号链接下。可先执行 chmod 600 paired-device.v1.json 修复权限，或运行 forget 清除后再重新 remember。',
    'The existing authorization file is corrupt, has overly broad permissions (not 0600), or is located under a symlink. Run chmod 600 paired-device.v1.json to fix permissions, or run forget to clear it before running remember again.',
  ],

  // doctor.mjs phase labels
  ['排队', 'queued'],
  ['开始执行', 'running'],
  ['首次有效输出', 'first output'],
  ['请求取消', 'cancelling'],
  ['完成', 'completed'],
  ['失败', 'failed'],
  ['取消', 'cancelled'],
  ['结果不明', 'uncertain'],

  // doctor.mjs print lines & generic messages
  [
    'DSH 忙碌：当前有对话或桥接任务在运行/排队，升级或关闭 DSH 前请先等结束。',
    'DSH busy: conversations or bridge jobs are currently running/queued; wait for them to finish before upgrading or quitting DSH.',
  ],
  [
    'DSH 状态：当前没有对话或桥接任务在运行/排队（后台命令不在统计内，关闭或升级 DSH 前请自行确认）。',
    'DSH status: no conversations or bridge jobs are currently running/queued (background commands are excluded; verify before quitting or upgrading DSH).',
  ],
  ['时间线有缺口，部分阶段没有记录。', 'Timeline has gaps; some phases were not recorded.'],
  ['--export 已停用。', '--export has been retired.'],
  ['请改用 --report --json --out 新文件，查连接时加 --remembered 或完整连接名。', 'Use --report --json --out <new file>. Add --remembered or a full connection name to check the connection.'],

  // doctor.mjs common advice, summaries & next steps
  ['从 DSH「桥接」面板复制完整连接名。', 'Copy the full connection name from the DSH "Bridge" panel.'],
  ['在 DSH 核对原任务的回执，不要重发。', 'Check the original job receipt in DSH; do not resubmit.'],
  ['稍后按原任务号查询。', 'Query again later using the original job ID.'],
  ['确认使用同一版本的完整 Bridge 工具包。', 'Confirm you are using the complete Bridge toolkit of the same version.'],
  ['连接名或参数组合不符。', 'Invalid connection name or option combination.'],
  ['--client 需要有效的客户端 ID 或别名。', '--client requires a valid client ID or alias.'],
  ['运行 node dsh-bridge.mjs init --list 查看 ID 和别名。', 'Run node dsh-bridge.mjs init --list for IDs and aliases.'],
  ['--clients 只能搭配 --client、--detected、--lang 和 --json。', 'Only --client, --detected, --lang and --json can accompany --clients.'],
  ['在报告中查任务时，请同时指定连接名或 --remembered。',
    'To check a job in a report, specify a connection name or --remembered.'],
  ['运行 node doctor.mjs --help 查看用法。', 'Run node doctor.mjs --help to view usage.'],
  ['结果正文仅在交互式终端显示。', 'Result body can only be displayed in an interactive terminal.'],
  ['在终端直接运行 --result，不要重定向。', 'Run --result directly in a terminal without output redirection.'],
  ['命令参数无效。', 'Invalid command arguments.'],
  ['此版本不能查询任务时间线。', 'This version does not support querying job timelines.'],
  ['未能核实原任务的状态或时间线。', 'Could not verify the original job status or timeline.'],
  ['当前许可下没有可读取的结果正文。', 'No readable result body is available under the current permission.'],
  ['在 DSH 查看原任务结果。', 'View the original job result in DSH.'],
  ['无法完成 Bridge 诊断。', 'Could not complete Bridge diagnostics.'],
  ['诊断内容超过 64 KiB，没有写入文件。', 'The diagnostics exceed 64 KiB, so no file was written.'],
  ['去掉连接参数，生成离线报告。', 'Omit the connection options to create an offline report.'],
  ['在 DSH 核对所选线路的订阅状态。', 'Check the selected route subscription status in DSH.'],
  ['无需操作。', 'No action needed.'],

  // doctor.mjs hostAdvice
  ['DSH Desktop 的载入进程已退出。', 'The DSH Desktop host process has exited.'],
  ['打开 DSH Desktop。', 'Open DSH Desktop.'],
  ['Harness Bridge 已在 DSH 停用。', 'Harness Bridge is disabled in DSH.'],
  ['在 DSH 启用 Harness Bridge。', 'Enable Harness Bridge in DSH.'],
  ['连接名对应的 DSH Host 不可达。', 'The DSH host for this connection name is unreachable.'],
  ['在 DSH「桥接」面板核对连接名。', 'Check the connection name in the DSH "Bridge" panel.'],
  ['当前 DSH_HOME 没有 Bridge 载入记录。', 'No Bridge activation record found under the current DSH_HOME.'],
  ['打开 DSH Desktop 并确认 Harness Bridge 已启用。', 'Open DSH Desktop and confirm Harness Bridge is enabled.'],
  ['无法确认 DSH 是否载入了 Bridge。', 'Could not confirm whether Bridge is loaded in DSH.'],
  ['在 DSH 确认 Harness Bridge 已启用。', 'Confirm Harness Bridge is enabled in DSH.'],
  ['DSH 正在恢复任务记录。', 'DSH is recovering its job journal.'],
  ['DSH 未按时回复健康查询。', 'DSH did not reply to the health probe in time.'],
  ['稍后重新运行 doctor。', 'Run doctor again later.'],
  ['连接的请求位已满。', 'All request slots on this connection are full.'],
  ['先结束多余的 bridge_wait。', 'End any extra bridge_wait calls first.'],
  ['已记住的连接未通过健康检查。', 'The remembered connection did not pass the health check.'],
  ['健康查询没有得到有效回复。', 'The health probe did not receive a valid reply.'],
  ['DSH 报告 Bridge 暂未就绪。', 'DSH reports that Bridge is not ready yet.'],
  ['所连对象不是日用 DSH 的实时 Bridge。', 'The connected peer is not the live Bridge of daily DSH.'],

  // doctor.mjs healthView summaries & next steps
  ['正等待本人确认配对。', 'Waiting for owner confirmation to pair.'],
  ['在 DSH「桥接」面板核对本次配对。', 'Verify this pairing request in the DSH "Bridge" panel.'],
  ['Smart Flash 已载入，未确认 Harness Bridge 是否已载入。', 'Smart Flash is loaded, but Harness Bridge loading is unconfirmed.'],
  ['Bridge 已载入，Smart Flash 执行能力未载入。', 'Bridge is loaded, but Smart Flash execution capability is not loaded.'],
  ['本机没有可用的会话授权。', 'No usable session authorization found on this device.'],
  ['DSH 端的连接位已满，这个对话暂时连不上。', 'DSH connection slots are full; this conversation cannot connect right now.'],
  ['本机授权仍在记录中，暂时无法连接 DSH 核实。', 'Local device authorization is still recorded, but DSH cannot be reached right now to verify.'],
  ['当前客户端已断开，本机授权仍在。', 'The current client is disconnected, while local device authorization remains intact.'],
  ['配对已断开或失效。', 'Pairing has disconnected or expired.'],
  ['在 DSH 重新配对后按原任务号查询。', 'Re-pair in DSH, then query using the original job ID.'],
  ['DSH Desktop 未运行，本机授权仍在记录中。', 'DSH Desktop is not running; local device authorization is still recorded.'],
  [
    '打开 DSH Desktop，已记住的授权会自动接上，不用重新配对。已有任务按原编号查询，不要重发。',
    'Open DSH Desktop; your remembered authorization will reconnect automatically without re-pairing. Query existing jobs by original ID; do not resubmit.',
  ],
  ['Harness Bridge 已在 DSH 停用，本机授权仍在记录中。', 'Harness Bridge is disabled in DSH; local device authorization is still recorded.'],
  [
    '在 DSH 重新启用 Harness Bridge，已记住的授权会自动接上，不用重新配对。',
    'Re-enable Harness Bridge in DSH; your remembered authorization will reconnect automatically without re-pairing.',
  ],
  ['已配对，DSH Host 未就绪。', 'Paired, but the DSH host is not ready.'],
  ['在 DSH「桥接」面板检查宿主状态。', 'Check host status in the DSH "Bridge" panel.'],
  ['已配对，Smart Flash 执行能力未载入。', 'Paired, but Smart Flash execution capability is not loaded.'],
  ['在 DSH 中检查 Smart Flash 插件。', 'Check the Smart Flash plugin in DSH.'],
  ["已连接 · 会话等用户审批。", "Connected · Session waiting for approval."],
  ["已连接 · 主会话等用户审批。", "Connected · Main session waiting for approval."],
  ["会话正等用户审批：DSH 桌面正在等用户在弹窗里批准或拒绝工具调用；已提交的任务按原任务号查状态，不要重发。", "The session is waiting for the user to approve or deny a tool call in the DSH Desktop prompt. Check submitted jobs by their original job ID. Do not resubmit."],
  ["主会话正等用户审批：DSH 桌面正在等用户在弹窗里批准或拒绝工具调用", "The main session is waiting for the user to approve or deny a tool call in the DSH Desktop prompt."],
  ["已连接 · 会话等用户回答。", "Connected · Session waiting for an answer."],
  ["已连接 · 主会话等用户回答。", "Connected · Main session waiting for an answer."],
  ["会话正等用户回答：DSH 桌面正在等用户在弹窗里回答问题；已提交的任务按原任务号查状态，不要重发。", "The session is waiting for the user to answer a question in the DSH Desktop prompt. Check submitted jobs by their original job ID. Do not resubmit."],
  ["主会话正等用户回答：DSH 桌面正在等用户在弹窗里回答问题", "The main session is waiting for the user to answer a question in the DSH Desktop prompt."],
  ["已连接 · 会话等用户确认。", "Connected · Session waiting for confirmation."],
  ["已连接 · 主会话等用户确认。", "Connected · Main session waiting for confirmation."],
  ["已连接 · 会话等待确认（当前无前端窗口）。", "Connected · Session waiting for confirmation (no live UI window)."],
  ["已连接 · 主会话等待确认（当前无前端窗口）。", "Connected · Main session waiting for confirmation (no live UI window)."],
  ["会话正等用户确认：DSH 桌面有待用户确认的弹窗；已提交的任务按原任务号查状态，不要重发。", "The session is waiting for the user to respond to a confirmation prompt in DSH Desktop. Check submitted jobs by their original job ID. Do not resubmit."],
  ["主会话正等用户确认：DSH 桌面有待用户确认的弹窗", "The main session is waiting for the user to respond to a confirmation prompt in DSH Desktop."],
  ["会话等待确认（当前无前端窗口）：DSH 桌面正在等用户在弹窗里批准或拒绝工具调用，请用户先打开 DSH 窗口；已提交的任务按原任务号查状态，不要重发。", 'Waiting for confirmation (no live UI window): DSH Desktop is waiting for the user to approve or deny a tool call. The user should open a DSH window first. Check submitted jobs by original job ID; do not resubmit.'],
  ["会话等待确认（当前无前端窗口）：DSH 桌面正在等用户在弹窗里回答问题，请用户先打开 DSH 窗口；已提交的任务按原任务号查状态，不要重发。", 'Waiting for confirmation (no live UI window): DSH Desktop is waiting for the user to answer a question. The user should open a DSH window first. Check submitted jobs by original job ID; do not resubmit.'],
  ["会话等待确认（当前无前端窗口）：DSH 桌面有待用户确认的弹窗，请用户先打开 DSH 窗口；已提交的任务按原任务号查状态，不要重发。", 'Waiting for confirmation (no live UI window): DSH Desktop has a prompt waiting for the user. The user should open a DSH window first. Check submitted jobs by original job ID; do not resubmit.'],
  ["主会话等待确认（当前无前端窗口）：DSH 桌面正在等用户在弹窗里批准或拒绝工具调用，请用户先打开 DSH 窗口", 'Main session is waiting for confirmation (no live UI window): DSH Desktop is waiting for the user to approve or deny a tool call. The user should open a DSH window first.'],
  ["主会话等待确认（当前无前端窗口）：DSH 桌面正在等用户在弹窗里回答问题，请用户先打开 DSH 窗口", 'Main session is waiting for confirmation (no live UI window): DSH Desktop is waiting for the user to answer a question. The user should open a DSH window first.'],
  ["主会话等待确认（当前无前端窗口）：DSH 桌面有待用户确认的弹窗，请用户先打开 DSH 窗口", 'Main session is waiting for confirmation (no live UI window): DSH Desktop has a prompt waiting for the user. The user should open a DSH window first.'],
  ["任务正等用户审批：请在 DSH 弹窗里批准或拒绝工具调用；按原任务号查询，不要重发。", 'Job is waiting for approval: approve or deny the tool call in DSH Desktop. Check by original job ID; do not resubmit.'],
  ["任务正等用户回答：请在 DSH 弹窗里回答问题；按原任务号查询，不要重发。", 'Job is waiting for an answer: answer the question in DSH Desktop. Check by original job ID; do not resubmit.'],
  ["任务正等用户确认：请在 DSH 处理待确认弹窗；按原任务号查询，不要重发。", 'Job is waiting for confirmation: handle the prompt in DSH Desktop. Check by original job ID; do not resubmit.'],
  ["任务等待确认（当前无前端窗口）：请先打开 DSH 窗口处理弹窗；按原任务号查询，不要重发。", 'Job is waiting for confirmation (no live UI window): open a DSH window to handle the prompt. Check by original job ID; do not resubmit.'],
  ["原任务等待确认（当前无前端窗口）。", "Original job is waiting for confirmation (no live UI window)."],
  ["请先打开 DSH 窗口处理待确认弹窗，不要重发。", "Open a DSH window first to handle the pending prompt; do not resubmit."],
  ["原任务正等用户审批。", "Original job is waiting for approval."],
  ["原任务正等用户回答。", "Original job is waiting for an answer."],
  ["原任务正等用户确认。", "Original job is waiting for confirmation."],
  ["请在 DSH 弹窗处理后按原任务号查询，不要重发。", "Handle the prompt in DSH, then query by original job ID; do not resubmit."],
  ['已连接 · 主会话忙碌。', 'Connected · Main session busy.'],
  ['已连接 · 会话忙碌。', 'Connected · Session busy.'],
  ['已连接 · 主会话已暂停。', 'Connected · Main session paused.'],
  ['已连接 · 会话已暂停。', 'Connected · Session paused.'],
  [
    '已连接 · 主会话正忙或有消息排队，旧任务仍待核实。主会话暂停接单。',
    'Connected · Main session is busy or has queued messages, and an older job still awaits review. Main session is paused for new jobs.',
  ],
  [
    '已连接 · 主会话这一轮空闲，旧任务仍待核实。主会话暂停接单。',
    'Connected · Main session is idle this turn, and an older job still awaits review. Main session is paused for new jobs.',
  ],
  ['已连接 · 订阅额度已用完。', 'Connected · Subscription quota exhausted.'],
  ['已连接 · 还没接入订阅账号。', 'Connected · No subscription account configured.'],
  ['已连接 · 当前地区或网络不可用。', 'Connected · Current region or network unavailable.'],
  ['已连接 · 会话权限是「完全权限」。', 'Connected · Session permission is set to "Full access".'],
  ['已连接 · 会话未打开。', 'Connected · Session is not open.'],
  ['已连接 · 暂不能发单。', 'Connected · Cannot submit jobs right now.'],
  ['本次配对通过 · 有发送许可', 'Pairing verified · Send permission granted'],
  ['本次配对通过 · 只读许可', 'Pairing verified · Read-only permission'],
  ['用 doctor.mjs --remembered --status 原任务号查询。', 'Query with doctor.mjs --remembered --status <original job ID>.'],
  ['用同一连接名加 --status 原任务号查询。', 'Query with the same connection name plus --status <original job ID>.'],
  ['Bridge 已在 DSH 载入，未配对。', 'Bridge is loaded in DSH, not paired.'],
  ['MCP 工具已载入，DSH Host 载入状态待确认。', 'MCP tools are loaded; DSH host status is unconfirmed.'],
  ['在 DSH 检查 Harness Bridge 插件。', 'Check the Harness Bridge plugin in DSH.'],

  // doctor.mjs jobView summaries & next steps
  ['原任务已完成。', 'Original job completed.'],
  ['原任务已失败。', 'Original job failed.'],
  ['原任务已取消。', 'Original job was cancelled.'],
  ['本人已确认停止，原任务结果仍不明。', 'Owner confirmed stop; original job result remains uncertain.'],
  ['不要重发原任务。', 'Do not resubmit the original job.'],
  ['原任务结果待核对。', 'Original job result requires review.'],
  ['原任务已超过截止时间。', 'Original job exceeded its deadline.'],
  ['原任务的执行连接未确认。', 'Execution connection for the original job is unconfirmed.'],
  ['原任务正在等待外部条件。', 'Original job is waiting on an external condition.'],
  ['在 DSH 查看等待原因。', 'Check the wait reason in DSH.'],
  ['原任务长时间没有有效进展。', 'Original job has made no meaningful progress for a long time.'],
  ['原任务正在排队，尚未执行。', 'Original job is queued and has not started yet.'],
  ['取消已请求，等待执行端确认。', 'Cancellation requested; waiting for confirmation from the runner.'],
  ['原任务正在执行。', 'Original job is running.'],

  // doctor-probe.mjs DesktopProbe BridgeIssue messages & next steps
  ['未找到同目录的 dsh-bridge.mjs。', 'Could not find dsh-bridge.mjs in the same directory.'],
  [
    '请核对同目录连接器文件是否完整，并使用 DSH 自带的 Node 24 重新运行或按 DEPLOY.md 重新同步连接器。',
    'Verify the connector files in this directory are intact, and re-run with DSH\'s bundled Node 24 or re-sync the connector per DEPLOY.md.',
  ],
  [
    'MCP 握手时，连接器没按时回应。还没检查 DSH 和授权。',
    'The connector did not respond in time during the MCP handshake. DSH and authorization have not been checked yet.',
  ],
  [
    '读取工具清单时，连接器没按时回应。还没检查 DSH 和授权。',
    'The connector did not respond in time while listing tools. DSH and authorization have not been checked yet.',
  ],
  ['请稍后重查。', 'Please check again later.'],
  ['Bridge 未完成 MCP 握手。', 'Bridge did not complete the MCP handshake.'],
  ['未读到 Bridge 工具清单。', 'Could not read the Bridge tool list.'],
  ['Bridge 工具数量、名称或必要参数与本版本不符。', 'Bridge tool count, names, or required parameters do not match this version.'],
  ['配对授权已过期。', 'Pairing authorization has expired.'],
  ['配对授权已撤回。', 'Pairing authorization has been revoked.'],
  ['该连接已有配对或正在等待确认。', 'This connection is already paired or waiting for confirmation.'],
  ['在 DSH「桥接」面板核对当前连接。', 'Check the current connection in the DSH "Bridge" panel.'],
  ['配对未获确认。', 'Pairing was not confirmed.'],
  ['对端未通过 DSH 身份核对。', 'The peer failed DSH identity verification.'],
  ['未与 DSH 完成配对。', 'Pairing with DSH is not complete.'],
  ['在 DSH「桥接」面板复制连接名后重新配对。', 'Copy the connection name from the DSH "Bridge" panel and re-pair.'],
  ['重新运行检查，确认 Bridge 仍能响应。', 'Re-run the check to confirm Bridge is still responsive.'],
  ['DSH 健康查询未成功。', 'DSH health probe failed.'],
  ['稍后重查 bridge_health，不要重发任务。', 'Check bridge_health again later; do not resubmit jobs.'],
  ['此连接下查不到该任务。', 'Job not found under this connection.'],
  ['在 DSH 核对原任务编号和绑定会话。', 'Verify the original job ID and bound session in DSH.'],
  ['记录正忙，本次操作未登记。', 'Journal is busy; this operation was not recorded.'],
  ['用原任务号查状态，仍在运行或排队时再按原号取消。', 'Check status with the original job ID, and cancel by the same ID if still running or queued.'],
  ['稍后按原请求编号核对，不要换号重发。', 'Verify later using the original request ID; do not resubmit with a new ID.'],
  ['当前连接不允许此操作。', 'This operation is not allowed on the current connection.'],
  ['在 DSH「桥接」面板核对授权。', 'Check authorization in the DSH "Bridge" panel.'],
  ['接到的不是 DSH Desktop 真实订阅连接器。', 'Connected peer is not the live DSH Desktop subscription connector.'],
  ['连接状态缺少必需字段或互相矛盾。', 'Connection status is missing required fields or contains conflicting values.'],
  ['已配对，但健康响应缺少就绪或授权字段。', 'Paired, but the health reply is missing readiness or permission fields.'],
  ['当前连接与指定连接名不一致。', 'Current connection does not match the specified connection name.'],
  ['在 DSH 核对要检查的连接名。', 'Verify the connection name to inspect in DSH.'],
  ['需要在交互式终端核对配对码。', 'An interactive terminal is required to verify the pairing code.'],
  ['在终端重新运行带连接名的命令。', 'Re-run the command with the connection name in a terminal.'],
  ['查询当前已绑定会话的线路。', 'Get the route of the paired session.'],
  ['长活诊断连接只接受当前会话的只读查询。', 'This diagnostic connection only accepts read-only queries about the current session.'],
  ['已配对 · MCP 只读 stdio 已开启；关闭输入或按 Ctrl+C 断开。', 'Paired · Read-only MCP over stdio is on. Close the input or press Ctrl+C to disconnect.'],
  ['完成配对的不是指定连接。', 'Pairing completed for a different connection than requested.'],

  // health-report.ts NEXT and REMEMBERED_TIPS strings
  [COMES_BACK + '已有任务按原编号查询，不要重发。', COMES_BACK_EN + ' Query existing jobs by original job ID; do not resubmit.'],
  [COMES_BACK + '本次没有提交，接上后用原 requestId 和相同文本再交。', COMES_BACK_EN + ' Nothing was submitted; once connected, submit again with the original requestId and the same text.'],
  [PEERS_FULL, PEERS_FULL_EN],
  [PEERS_FULL + '本次没有提交，有空位后用原 requestId 和相同文本再交。', PEERS_FULL_EN + ' Nothing was submitted; once a slot is free, submit again with the original requestId and the same text.'],
  ['需临时连接时，启动不带 --remembered 的 dsh-bridge.mjs；请用户在 DSH 桥接面板启用连接，复制完整连接名，再用它调用 bridge_pair，由本人确认。',
    'For a temporary connection, start dsh-bridge.mjs without --remembered. Ask the user to enable the connection in the DSH Bridge panel and copy the full connection name. Then call bridge_pair with it; the user confirms it.'],
  [
    '已连接且可发单：用 bridge_submit 发单，结果按原任务编号用 bridge_status 或 bridge_wait 查询。',
    'Connected and ready to send: submit jobs with bridge_submit, and check results with bridge_status or bridge_wait using the original job ID.',
  ],
  [
    '会话忙：请等当前回合结束；已提交的任务按原任务号查状态，不要重发。',
    'Session is busy: wait for the current turn to finish. Check submitted jobs by original job ID; do not resubmit.',
  ],
  [
    '会话有待核实任务：请用户在 DSH 按原任务号核对，确认已停止后再解除暂停。不要重发。',
    'Session has a job awaiting review. The user should check it in DSH by original job ID and lift the pause only after confirming it has stopped. Do not resubmit.',
  ],
  [
    '主会话正忙，请等当前回合结束。已有任务按原任务号查，不要换 requestId 重发。独立的新任务可用 sessionId:"new" 另开工作会话。',
    'Main session is busy; wait for the current turn to finish. Check existing jobs by original job ID; do not resubmit with a new requestId. Independent new jobs can use a new work session with sessionId:"new".',
  ],
  [
    '主会话有旧任务待核实。请用户在 DSH 主会话点「桥接」，按原任务号核对，本人确认已停再解除暂停。原号用 bridge_list 查，不要换 requestId 重发。独立的新任务可用 sessionId:"new" 另开工作会话。',
    'Main session has an older job awaiting review. Ask the user to open "Bridge" in the DSH main session, check it by original job ID, and lift the pause only after confirming it has stopped. Use bridge_list to find the ID; do not resubmit with a new requestId. Independent new jobs can use a new work session with sessionId:"new".',
  ],
  [
    '已连接，但会话当前不能接收新任务：请用户在 DSH 桥接面板查看原因；已有任务按原任务号查询。',
    'Connected, but the session cannot accept new jobs right now. The user should check the reason in the DSH Bridge panel. Check existing jobs by original job ID.',
  ],
  [
    '订阅额度用完了，现在发单会被拒：请用户等额度恢复，或在 DSH 换用其他订阅。已有任务按原任务号查询。',
    'Subscription quota is used up, so new jobs will be rejected. The user should wait for the reset or switch to another subscription in DSH. Check existing jobs by original job ID.',
  ],
  [
    '还没接入订阅账号，现在发单会被拒：请用户到 DSH「设置 → 模型」添加。',
    'No subscription account is configured, so new jobs will be rejected. The user should add one in DSH "Settings → Models".',
  ],
  [
    '当前地区或网络不可用，现在发单会被拒：请用户检查网络或代理地区设置，或改用其他可用线路。已有任务按原任务号查询。',
    'Current region or network is unavailable, so new jobs will be rejected. The user should check the network or proxy region settings, or switch to another available route in DSH. Check existing jobs by original job ID.',
  ],
  [
    '会话当前是完全权限，不能收任务：请用户在 DSH 改为「仅可查看」或「工作区内修改」。已有任务按原任务号查询。',
    'Session is set to Full access and cannot accept jobs. The user should switch it to "Read Only" or "Workspace Write" in DSH. Check existing jobs by original job ID.',
  ],
  [
    '已授权的会话尚未打开：可以直接发新任务，DSH 会先打开会话，核对模型和权限后再执行。查旧任务用原任务号。',
    'The authorized session is not open yet, but new jobs can be sent: DSH opens it first and checks its model and permission. Check older jobs by the original job ID.',
  ],
  [
    '已连接且有发送许可，但 Smart Flash 当前不可用，发单会被拒绝：请用户在 DSH 启用 Smart Flash，再查 bridge_health。',
    'Connected with send permission, but Smart Flash is currently unavailable and submissions will be rejected. Ask the user to enable Smart Flash in DSH, then check bridge_health again.',
  ],
  [
    '此连接只能查看：需要发单时先 bridge_disconnect，再由本人在 DSH 重新配对并勾选允许发送。',
    'This connection is read-only: to send jobs, call bridge_disconnect first, then have the user pair again in DSH and tick the box that allows sending.',
  ],
  [
    '此连接只能查看，Smart Flash 也不可用：如需发单，请用户先在 DSH 启用 Smart Flash。',
    'This connection is read-only and Smart Flash is unavailable. To send jobs, the user should first enable Smart Flash in DSH.',
  ],
  [
    'Bridge 已在 DSH 载入：请用户在要用的会话打开桥接面板启用连接，复制完整连接名，再用它调用 bridge_pair。',
    'Bridge is loaded in DSH. Ask the user to open the Bridge panel in the target session, enable the connection and copy the full connection name. Then call bridge_pair with it.',
  ],
  [
    'Bridge 已载入，Smart Flash 当前不可用：只读诊断仍可用；要启用手工连接，请用户先在 DSH 启用 Smart Flash。',
    'Bridge is loaded, but Smart Flash is currently unavailable. Read-only diagnostics still work. To use manual connections, the user should first enable Smart Flash in DSH.',
  ],
  [
    '只确认了 Smart Flash：请用户在 DSH 确认已启用 Harness Bridge，再查 bridge_health。',
    'Only Smart Flash was confirmed. Ask the user to confirm that Harness Bridge is enabled in DSH, then check bridge_health again.',
  ],
  [
    '配对等待本人确认：请用户在 DSH 桥接面板输入这六位码，要让这个工具发任务就同时勾选「允许这个工具发送和取消任务」，再确认；等用户回复后再调用一次 bridge_connection 查看结果，不要循环查询。',
    'Pairing awaits owner confirmation: ask the user to enter the 6-digit code in the DSH Bridge panel, check "Allow this tool to send and cancel tasks" if this tool should send tasks, and confirm pairing personally; after the user replies, call bridge_connection once without polling.',
  ],
  [
    '配对未获确认（被拒绝或超时）：如仍需连接，重新 bridge_pair，并请本人在 DSH 及时核对确认。',
    'Pairing was not confirmed (rejected or timed out): if it is still needed, call bridge_pair again and ask the user to check and confirm promptly in DSH.',
  ],
  [
    '这个连接名当前没有会话在监听：请用户在 DSH 会话的桥接面板重新启用连接，复制新的完整连接名，再用它 bridge_pair。',
    'No session is listening on this connection name. Ask the user to enable the connection again in the Bridge panel of the DSH session and copy the new full connection name. Then call bridge_pair with it.',
  ],
  [
    'DSH 端的连接位已满，或另一个配对正在等本人确认：请用户在 DSH 的桥接面板处理掉那个配对请求，或断开不再使用的 T3 连接，再重新 bridge_pair。',
    'DSH connection slots are full, or another pairing awaits confirmation: ask the user to handle that request or disconnect unused T3 links in the DSH Bridge panel, then call bridge_pair again.',
  ],
  [
    '握手失败：确认 T3 连接器与 DSH 中的 Bridge 为同一版本后，重新 bridge_pair。',
    'Handshake failed: confirm the T3 connector and DSH Bridge plugin are the same version, then call bridge_pair again.',
  ],
  [
    '对方未通过 DSH 实时 Bridge 校验：请用户从日用 DSH 的桥接面板复制完整连接名，只用它重新 bridge_pair。',
    'The peer failed live DSH Bridge verification. Ask the user to copy the full connection name from the Bridge panel of their everyday DSH, and call bridge_pair again with only that name.',
  ],
  [
    '配对过程中连接被关闭：请用户确认该会话仍打开且已启用桥接，再重新 bridge_pair。',
    'The connection closed during pairing. Ask the user to confirm that the session is still open and the bridge is enabled, then call bridge_pair again.',
  ],
  [
    '连接名无效：请用户从 DSH 桥接面板复制完整连接名，再用它重新 bridge_pair。',
    'Invalid connection name. Ask the user to copy the full connection name from the DSH Bridge panel, then call bridge_pair again with it.',
  ],
  [
    '上次配对未完成：请用户从 DSH 桥接面板复制完整连接名，再用它重新 bridge_pair。',
    'The previous pairing did not complete. Ask the user to copy the full connection name from the DSH Bridge panel, then call bridge_pair again with it.',
  ],
  [
    '本机与 DSH 记录的设备密钥不一致，旧授权不能沿用：请本人在 DSH 核对后重新 bridge_pair。',
    'The device keys recorded here and in DSH do not match, so the old authorization cannot be reused: ask the user to check in DSH, then call bridge_pair again.',
  ],
  [
    '本端已断开连接：需要继续时用桥接面板上的完整连接名重新 bridge_pair，并由本人在 DSH 确认。',
    'Disconnected from this side: to continue, call bridge_pair with the full connection name from the Bridge panel and have the user confirm in DSH.',
  ],
  [
    '连接已断开：请本人在 DSH 重新配对；之后先按原任务编号查询，不要换 requestId 重发。',
    'Connection lost: ask the user to pair again in DSH, then query by original job ID first; do not resubmit with a new requestId.',
  ],
  [
    '本机授权没有了（撤销过、停用过桥接或没记住过）：请用户在 DSH 原会话点「桥接」→「管理连接」→「记住这台电脑」，带 --profile 的在「桥接」里重新授权。没有按钮就先不带 --remembered 配对，完成一笔任务。先按原任务编号查询，不要重发。',
    'This computer has no authorization now (it was revoked, the bridge was disabled, or it was never remembered). The user should click "Bridge" → "Manage connection" → "Remember this device" in the original DSH session, or for a connector started with --profile, give that tool access again under "Bridge". If the button is missing, first pair without --remembered and complete one job. Check by original job ID first; do not resubmit.',
  ],
  [
    '本机授权只能查看：需要发单时，请用户在原会话点「桥接」→「管理连接」→「改权限」，选「可发单」。',
    'This computer has read-only authorization. To send jobs, the user should click "Bridge" → "Manage connection" → "Change permission" in the original session and choose "Can send".',
  ],
  [
    '这个对话主动断开过，本机授权还在：重开 T3 对话就会自动连上，不用重新配对。',
    'This conversation disconnected explicitly while local device authorization remains intact: reopen the T3 conversation to reconnect automatically without re-pairing.',
  ],
  [
    '已记住的连接未通过健康检查：请用户在 DSH 核对本机授权及两端版本，再查 bridge_health。',
    'The remembered connection failed the health check. Ask the user to check in DSH the authorization of this computer and that both sides have matching versions, then check bridge_health again.',
  ],
  [
    '授权已被本人在 DSH 撤回：如需继续，请本人重新配对；之后先按原任务编号查询，不要换 requestId 重发。',
    'The user revoked authorization in DSH: to continue, ask the user to pair again, then query by original job ID first; do not resubmit with a new requestId.',
  ],
  [
    '授权已到期：请本人在 DSH 重新配对；之后先按原任务编号查询，不要换 requestId 重发。',
    'Authorization has expired: ask the user to pair again in DSH, then query by original job ID first; do not resubmit with a new requestId.',
  ],
  [
    '授权已失效（被撤回或已到期）：请本人在 DSH 重新配对；之后先按原任务编号查询，不要换 requestId 重发。',
    'Authorization is no longer valid (revoked or expired): ask the user to pair again in DSH, then query by original job ID first; do not resubmit with a new requestId.',
  ],
  [
    'DSH 端已关闭这条连接（会话停用了桥接或已关闭）：请用户在会话的桥接面板重新启用连接，再用新的完整连接名重新 bridge_pair。',
    'DSH closed this connection (the bridge was disabled for the session, or the session was closed). Ask the user to enable the connection again in the Bridge panel of the session, then call bridge_pair with the new full connection name.',
  ],
  [
    'DSH Desktop 没在运行：请用户打开它，再查 bridge_health。记住过本机的会自动接上，不用重新配对。',
    'DSH Desktop is not running: ask the user to open it, then check bridge_health again. A remembered computer reconnects by itself, without pairing again.',
  ],
  [
    'Harness Bridge 已在 DSH 停用：请用户在 DSH 重新启用 Harness Bridge，再查 bridge_health。',
    'Harness Bridge is disabled in DSH. Ask the user to enable it again there, then check bridge_health again.',
  ],
  [
    '连接名对应的 DSH 会话不可达：请用户打开 DSH Desktop 并在会话的桥接面板启用连接，再用新的完整连接名重新 bridge_pair。',
    'The DSH session for this connection name is unreachable. Ask the user to open DSH Desktop and enable the connection in the Bridge panel of the session, then call bridge_pair with the new full connection name.',
  ],
  [
    '所连对象不是日用 DSH 的实时 Bridge：先 bridge_disconnect，再请用户从日用 DSH 的桥接面板复制完整连接名，用它重新配对。',
    'The connected peer is not the live Bridge of the everyday DSH. Call bridge_disconnect first, then ask the user to copy the full connection name from the Bridge panel of their everyday DSH and pair again with it.',
  ],
  [
    'DSH 报告 Bridge 暂未就绪：稍后再查 bridge_health，期间不要发单。',
    'DSH reports Bridge is not ready yet: check bridge_health again shortly and do not submit jobs in the meantime.',
  ],
  [
    '当前 DSH_HOME 下没有 Bridge 载入记录：请用户打开 DSH Desktop 并启用 Harness Bridge，再查 bridge_health。',
    'No Bridge activation record found under the current DSH_HOME. Ask the user to open DSH Desktop and enable Harness Bridge, then check bridge_health again.',
  ],
  [
    '无法确认 Bridge 是否已在 DSH 载入：请用户在 DSH Desktop 确认 Harness Bridge 已启用，再查 bridge_health。',
    'Could not confirm whether Bridge is loaded in DSH. Ask the user to confirm in DSH Desktop that Harness Bridge is enabled, then check bridge_health again.',
  ],
  [
    '任务记录暂时被占用：稍后按原任务号查询，不要重发任务。',
    'Job journal is temporarily busy: query again later using the original job ID; do not resubmit.',
  ],
  [
    'DSH 未按时回复健康查询：稍后再查 bridge_health；在途任务按原编号查询，不要重发。',
    'DSH did not reply to the health probe in time. Check bridge_health again later. Check jobs in progress by original job ID; do not resubmit.',
  ],
  [
    '本连接的请求位已满（多为长等待占用）：先结束多余的 bridge_wait 或等进行中的请求返回，再查 bridge_health；不要重发任务。',
    'Request slots on this connection are full (usually because of long waits). End extra bridge_wait calls or wait for requests in progress to return, then check bridge_health again. Do not resubmit any job.',
  ],
  [
    '健康查询没有得到有效回复：先 bridge_disconnect，再请本人在 DSH 重新配对；之后按原任务编号查询。',
    'The health probe got no valid reply: call bridge_disconnect first, then ask the user to pair again in DSH; afterwards query by original job ID.',
  ],

  // diagnostics.ts COMMAND_ROWS / METER_ROWS / TEXT strings (for doctor --status failed jobs)
  [
    '尚未配对。请从 DSH「桥接」面板复制完整连接名发起配对，由本人在 DSH 确认。',
    'Not paired yet. Copy the full connection name from the DSH "Bridge" panel to start pairing; the user confirms it in DSH.',
  ],
  [
    '连接未配对或已更换。请用户从 DSH「桥接」面板复制完整连接名，再重新发起配对。',
    'The connection is not paired or has changed. The user should copy the full connection name from the DSH "Bridge" panel; then start pairing again.',
  ],
  [
    '配对已过期。请本人重新配对；连上后先按原任务号查询，不要重发。',
    'Pairing has expired. Ask the user to pair again; once connected, query by original job ID first and do not resubmit.',
  ],
  [
    '配对请求已变化或失效，没有作任何确认。请重新发起配对。',
    'Pairing request changed or expired with no confirmation applied. Start pairing again.',
  ],
  [
    '已有连接或待确认的配对。请先查看当前连接状态；换会话前先断开。',
    'A connection or pending pairing already exists. Check current connection status and disconnect before switching sessions.',
  ],
  [
    '配对没有完成。请重新发起配对，由本人在 DSH 确认。',
    'Pairing did not complete. Start pairing again; the user confirms it in DSH.',
  ],
  [
    '连接已丢失。请重新配对；连上后先按原任务号查询，不要重发。',
    'Connection lost. Re-pair and query by the original job ID first; do not resubmit.',
  ],
  [
    '连不上 DSH，本机授权仍在。请用户打开 DSH Desktop，会自动接上，不用重新配对；已有任务按原号查询，不要重发。',
    'Cannot reach DSH; the authorization on this computer is still there. The user should open DSH Desktop. The link then comes back by itself, without pairing again. Check existing jobs by original job ID; do not resubmit.',
  ],
  [
    '等待超时，任务状态尚未确认。请按原任务号继续用 bridge_wait 查询，不要重发任务。',
    'Wait timed out before job status was confirmed. Continue checking with bridge_wait using the original job ID; do not resubmit.',
  ],
  [
    '无法确认对端是本机 DSH，连接已放弃。请用户从 DSH「桥接」面板重新复制连接名，再配对。',
    'Could not confirm that the peer is DSH on this computer, so the connection was dropped. The user should copy the connection name again from the DSH "Bridge" panel; then pair again.',
  ],
  [
    '对端模式不符（模拟版与真实订阅版混用）。请用户确认安装的是正确版本的 Bridge。',
    'Peer mode mismatch (a simulation build mixed with a live subscription build). The user should check that the right Bridge build is installed.',
  ],
  [
    '本地连接已断开。请重新配对；连上后先按原任务号查询，不要重发。',
    'Local connection closed. Re-pair and query by original job ID first; do not resubmit.',
  ],
  [
    '授权已被撤回。请本人重新配对；连上后先按原任务号查询，不要重发。',
    'Authorization was revoked. Ask the user to pair again; once connected, query by original job ID first and do not resubmit.',
  ],
  [
    '本人拒绝或没有及时确认配对。需要时请重新发起配对。',
    'The user rejected the pairing or did not confirm it in time. Start pairing again if needed.',
  ],
  [
    '配对已取消。需要时请重新发起配对。',
    'Pairing was cancelled. Start pairing again if needed.',
  ],
  [
    '连接名格式不对。请用户从 DSH「桥接」面板复制完整连接名。',
    'Invalid connection name format. The user should copy the full connection name from the DSH "Bridge" panel.',
  ],
  [
    '找不到可连接的 DSH 桥接。请确认 DSH 已打开，且该会话已启用桥接。',
    'No reachable DSH Bridge found. Confirm DSH is open and Bridge is enabled for the session.',
  ],
  [
    '连接名已被其他进程占用。请用户在 DSH「桥接」面板重新启用桥接。',
    'The connection name is already in use by another process. The user should enable the bridge again in the DSH "Bridge" panel.',
  ],
  [
    '连接握手或协议校验失败。请确认两端是同一版本的 Bridge，再重新配对。',
    'Connection handshake or protocol verification failed. Confirm both sides run the same Bridge version, then re-pair.',
  ],
  [
    '连接没有按时回复，这次请求的结果不明。请按原任务号查询状态，不要换请求号重发。',
    'The connection did not reply in time, so the outcome of this request is unknown. Check the status by original job ID; do not resubmit with a new request ID.',
  ],
  [
    '本连接的请求位已满。请等进行中的等待结束后再查询，不要为此换号重发。',
    'Request slots on this connection are full. Wait for active waits to finish before querying again; do not resubmit with a new ID.',
  ],
  [
    '任务记录正忙，本次操作未登记。请先按原号核对，不要换号重发。',
    'The job journal is busy and this operation was not recorded. Check by original ID first; do not resubmit with a new ID.',
  ],
  [
    '任务记录写不进去，这个任务没有发出。请用户检查磁盘空间和权限，再作为新任务提交。',
    'The job journal cannot be written, so this job was not sent. The user should check disk space and permissions; then submit it as a new job.',
  ],
  [
    '请求或回复超过大小限制。请缩短任务文本，或减少一次查询的任务数。',
    'Request or reply exceeded the size limit. Shorten the task text or query fewer jobs at once.',
  ],
  [
    '对端处理请求时出错，原因无法识别。请导出本报告供排查；结果不明时不要重发。',
    'The peer failed while handling the request for an unrecognized reason. Export this report for troubleshooting; do not resubmit when the outcome is uncertain.',
  ],
  [
    '本地连接参数无效。请导出本报告供排查。',
    'Invalid local connection options. Export this report for troubleshooting.',
  ],
  [
    '此连接只能查看状态。需要发送时，请本人重新配对并允许发送。',
    'This connection can only view status. To send jobs, ask the user to pair again and allow sending.',
  ],
  [
    '发送许可在执行前失效，任务按结果不明处理。请用户先在 DSH 核对并确认停止，不要重发。',
    'Send permission expired before execution, so the outcome of this job is treated as unknown. Do not resubmit. The user should check it in DSH and confirm that it has stopped.',
  ],
  [
    'DSH 只收普通文本，开头不能是 /，任务没有发出。请改成普通文字再交。',
    'DSH only accepts plain text that does not start with "/", so the job was not sent. Rewrite as plain text and submit again.',
  ],
  [
    '命令格式不正确。请按工具说明的字段调用。',
    'Invalid command format. Call the tool with the fields documented in its schema.',
  ],
  [
    '这个会话不归这条连接用，任务没有发出。请核对 sessionId，或用 sessionId:"new" 另开。不要只去掉它：那会发进用户的主对话。',
    'That session does not belong to this connection, so the job was not sent. Check sessionId or use sessionId:"new" instead of dropping it (which would send into the user\'s primary conversation).',
  ],
  [
    '该会话不属于当前桥接或已关闭。请改用任务所在的会话，或不指定会话。',
    'That session does not belong to this bridge or is closed. Use the session owning the job or omit sessionId.',
  ],
  [
    '该任务不属于当前连接或会话，或任务号有误。请核对连接名与原任务号。',
    'That job does not belong to this connection/session or the job ID is invalid. Check the connection name and original job ID.',
  ],
  [
    '会话不一致，本次结果没有采用。请按原任务号核对任务所在的会话。',
    'Session mismatch; this result was discarded. Check which session owns the original job ID.',
  ],
  [
    '指定的线路无效。请选择 auto 或已登记的订阅线路（不支持 official）。',
    'Invalid route selected. Choose auto or a registered subscription route (official is not supported).',
  ],
  [
    '该操作只能在本机完成，不能经远程连接调用。',
    'This operation can only be performed locally and cannot be invoked remotely.',
  ],
  [
    '时间线只能按单个任务号查询。',
    'Timelines can only be queried for a single job ID.',
  ],
  [
    '该请求号已登记了不同的输入。请核对原任务；只有新的委托才使用新请求号。',
    'This request ID is already registered with different input. Check the original job; only use a new request ID for a new task.',
  ],
  [
    '该请求号已在本机另一会话用过，本次未提交。请到原会话核对结果，不要重提；新任务请换新号。',
    'This request ID was already used in another session on this computer, so nothing was submitted. The user should check the result in that session; do not resubmit. Use a new ID for a new job.',
  ],
  [
    '同一任务的等待过多。请结束多余的等待，改为按原任务号查询。',
    'Too many concurrent waits on the same job. End extra waits and query by original job ID instead.',
  ],
  [
    '这条连接已有多个长等待。请按原任务号查询状态或事件，不要重发。',
    'This connection already has several long waits. Check status or events by original job ID; do not resubmit.',
  ],
  [
    '批量等待不能指定事件序号，只支持按批等待。请按工具说明传参。',
    'Batch waits cannot specify an event cursor and only support waiting on the batch. Check the tool parameters.',
  ],
  [
    '请只传单个任务编号或编号列表其中之一，不要同时传或都留空。',
    'Provide either a single job ID or a list of IDs, not both or neither.',
  ],
  [
    '批量编号数量超出范围。请分批调用，单笔直接传单个编号。',
    'Batch ID count is out of range. Split into smaller batches or pass a single ID directly.',
  ],
  [
    '批量列表中存在无效任务编号。请使用原回执返回的任务号再查。',
    'The batch list contains an invalid job ID. Use the job ID returned in the original receipt.',
  ],
  [
    '批量列表中有重复任务编号。去掉重复项后再试。',
    'The batch list contains duplicate job IDs. Remove duplicates and try again.',
  ],
  [
    '这一项未能确认结果，其余项不受影响。请先按原任务号查询，不要换号重发。',
    'The result of this item could not be confirmed; the other items are not affected. Check by original job ID first; do not resubmit with a new ID.',
  ],
  [
    '独立通道仍有在途任务。请等它们结束后再切换目标。',
    'The independent channel still has in-flight jobs. Wait for them to finish before switching targets.',
  ],
  [
    '当前 DSH 会话暂不能使用桥接（未在运行，或不是普通根会话）。请在 DSH 打开该会话后再查。',
    'The current DSH session cannot use Bridge right now (not running or not an ordinary root session). Open the session in DSH and check again.',
  ],
  [
    '该会话尚未启用桥接。请用户在 DSH「桥接」面板启用。',
    'The bridge is not enabled for this session yet. The user should enable it in the DSH "Bridge" panel.',
  ],
  [
    '桥接正在关闭。请用户稍后在 DSH 刷新状态。',
    'The bridge is closing. The user should refresh the status in DSH shortly.',
  ],
  [
    '桥接正在关闭。请用户稍后在 DSH 刷新状态；结果不明时不要重发。',
    'The bridge is closing. The user should refresh the status in DSH shortly. Do not resubmit if the outcome is unknown.',
  ],
  [
    'Bridge 已停止，本次没有提交。请用户重新启动 Bridge，之后先按原任务号查询。',
    'Bridge is stopped and nothing was submitted. The user should restart Bridge; after that, check by original job ID first.',
  ],
  [
    'Smart Flash 订阅服务不可用。请用户在 DSH 确认 Smart Flash 插件已启用。',
    'The Smart Flash subscription service is unavailable. The user should confirm in DSH that the Smart Flash plugin is enabled.',
  ],
  [
    'Smart Flash 已重载。请用户在 DSH 按原任务号核对已执行的部分，不要重发。',
    'Smart Flash was reloaded. Do not resubmit. The user should check in DSH by original job ID what already ran.',
  ],
  [
    '桥接在执行期间卸载，结果待核实。请用户重新启用后在 DSH 按原任务号核对结果，不要重发。',
    'The bridge was unloaded while the job ran, so the outcome needs review. Do not resubmit. The user should enable the bridge again and check the result in DSH by original job ID.',
  ],
  [
    '会话处于完全权限；前面的步骤可能已经执行，请用户先到 DSH 切回「仅可查看」或「工作区内修改」，不要直接重提。',
    'The session is set to Full access, and earlier steps may have run. Do not resubmit automatically. The user should first switch it back to "Read Only" or "Workspace Write" in DSH.',
  ],
  [
    '无法确认会话权限；前面的步骤可能已经执行，请用户先到 DSH 核对「仅可查看」或「工作区内修改」，不要直接重提。',
    'The session permission could not be verified, and earlier steps may have run. Do not resubmit automatically. The user should first check in DSH that it is "Read Only" or "Workspace Write".',
  ],
  [
    '当前模型不支持指定推理强度；前面的步骤可能已经执行，请用户先到 DSH 核对，不要直接重提。',
    'The current model does not support the requested reasoning effort, and earlier steps may have run. Do not resubmit automatically. The user should check in DSH first.',
  ],
  [
    '执行期间线路改变。请用户在 DSH 按原任务号核对已执行的部分，不要重发。',
    'The route changed while the job ran. Do not resubmit. The user should check in DSH by original job ID what already ran.',
  ],
  [
    '会话已关闭或删除。请用户到 DSH 核对结果，不要直接重提。',
    'The session was closed or deleted. Do not resubmit automatically. The user should check the result in DSH.',
  ],
  [
    '该线路不属于已授权订阅；前面的步骤可能已经执行，请用户先到 DSH 核对，不要直接重提。',
    'That route is not an authorized subscription, and earlier steps may have run. Do not resubmit automatically. The user should check in DSH first.',
  ],
  [
    '宿主未进入本回合。请用户在 DSH 确认原会话状态。',
    'The host did not enter this turn. The user should check the state of the original session in DSH.',
  ],
  [
    '订阅额度已用尽；前面的步骤可能已经执行，请用户先到 DSH 核对，不要直接重提。',
    'The subscription quota is used up, and earlier steps may have run. Do not resubmit automatically. The user should check in DSH first.',
  ],
  [
    '用户中途调低了会话权限，这笔任务和它派出的子代理已停下，结果待核实。请用户在 DSH 按原任务号核对已执行的部分，不要重发。',
    'The user lowered the session permission partway. This job and its subagents were stopped, and the outcome needs review. Do not resubmit. The user should check in DSH by original job ID what already ran.',
  ],
  [
    '当前线路不能用于这笔任务。不要直接重提；请用户先在 DSH 核对已执行的部分，再到 Smart Flash 选用订阅线路。',
    'The current route cannot serve this job. Do not resubmit automatically. The user should check in DSH what already ran, then choose a subscription route in Smart Flash.',
  ],
  [
    '还没接入订阅账号，任务没有发出。请用户先到 DSH「设置 → 模型」添加订阅账号。',
    'No subscription account is configured, so the job was not sent. The user should first add one in DSH "Settings → Models".',
  ],
  [
    '没有可用的订阅线路；前面的步骤可能已经执行，请用户先到 DSH 核对，不要直接重提。',
    'No subscription route is available, and earlier steps may have run. Do not resubmit automatically. The user should check in DSH first.',
  ],
  [
    '已执行，用户在中途加了话，后面的回答不转给 T3，请用户到 DSH 对话里看，不要自动重发。工作会话从此归用户，新任务用 sessionId:"new" 另开。',
    'The job ran, but the user added a message partway, so later replies are not forwarded to T3. Do not resubmit automatically. The user should read them in the DSH chat. The work session now belongs to the user; start new jobs with sessionId:"new".',
  ],
  [
    '已执行，但没有给出正文。请用户先到 DSH 对话里核对回答，不要直接重提。',
    'The job ran but gave no answer text. Do not resubmit automatically. The user should check the reply in the DSH chat first.',
  ],
  [
    'DSH 未能创建工作会话，任务没有发出。不要往主会话补发需要上文的活；另开工作会话、把上文写进正文，换新请求号再交。',
    'DSH could not create a work session, so the job was not sent. Do not send context-dependent work to the main session; open a new work session with the context included and a new request ID.',
  ],
  [
    'DSH 会话已切到远程主机，已拦下本地工作会话派单。请用户在 DSH 核对目标机器和已执行的步骤，不要自动重发。',
    'The DSH session switched to a remote host, so sending to a local work session was blocked. Do not resubmit automatically. The user should check the target machine and what already ran in DSH.',
  ],
  [
    '现在不能另开会话，任务没有发出。带 cwd 或接着旧会话问的，请用户在面板打开「T3 可以同时派多笔」；其他任务可去掉 sessionId 发到主会话。',
    'Opening another session is not possible right now, so the job was not sent. For a job with cwd or one that continues an older session, ask the user to turn on "Allow T3 to run parallel tasks" in the panel; any other job may omit sessionId and run in the main session.',
  ],
  [
    '用户没有打开（或刚关掉）「T3 可以自己选文件夹」，这笔没有继续。请用户在桥接面板的「连接与授权」里打开。不要自己去掉 cwd：那样会在主会话的文件夹里动手。',
    'The user has not turned on "Allow T3 to pick folders" (or just turned it off), so this job did not continue. Ask the user to turn it on under "Connection & access" in the Bridge panel. Do not drop cwd yourself: the work would then happen in the folder of the main session.',
  ],
  [
    '指定的文件夹不存在或打不开，任务没有发出。请核对完整路径，换新请求号再交。',
    'The specified folder does not exist or cannot be opened, so the job was not sent. Verify the full path and submit with a new request ID.',
  ],
  [
    '这个文件夹不能指定（整个硬盘、整个用户文件夹、放设置的文件夹、DSH 或系统文件夹、网络位置），任务没有发出。请换成具体的项目文件夹，换新请求号再交。',
    'This folder is not allowed (whole drive, user home, config directory, DSH/system directory, or network location), so the job was not sent. Choose a specific project folder and submit with a new request ID.',
  ],
  [
    '指定文件夹只能配合新工作会话使用，任务没有发出。已有会话固定在原文件夹中。',
    'A custom folder can only be used with a new work session, so the job was not sent. Existing sessions stay bound to their original folder.',
  ],
  [
    '指定的文件夹路径格式无效，任务没有发出。请提供不含控制字符的完整文件夹路径。',
    'The specified folder path format is invalid, so the job was not sent. Provide a full folder path without control characters.',
  ],
  [
    '任务文本超过长度上限，本次未提交。请精简文本或拆成多个任务再提交。',
    'Task text exceeds the maximum length, so nothing was submitted. Shorten the text or split into multiple jobs.',
  ],
  [
    '当前会话正忙，请求没有发出。请等当前对话空闲后再提交。',
    'The current session is busy, so the request was not sent. Wait until the conversation is idle before submitting.',
  ],
  [
    '这个对话主动断开过。请重开 T3 对话，连上后先按原任务号核对，不要重发。',
    'This conversation disconnected explicitly. The user should reopen the T3 conversation. Once connected, check by original job ID first; do not resubmit.',
  ],
  [
    '目标会话未在运行。请用户在 DSH 打开该会话后再试。',
    'The target session is not running. The user should open it in DSH; then try again.',
  ],
  [
    '桥接仅支持普通根会话（子代理会话不可用）。请用户切换回根会话后再试。',
    'The bridge only works in ordinary root sessions, not in subagent sessions. The user should switch back to a root session; then try again.',
  ],
  [
    '当前会话类型不支持桥接。请用户切换回普通根会话后再试。',
    'This type of session does not support the bridge. The user should switch back to an ordinary root session; then try again.',
  ],
  [
    '当前模型不在桥接许可范围内。请用户在 DSH 模型菜单选择允许的模型后再试。',
    'The bridge may not use the current model. The user should choose an allowed model in the DSH model menu; then try again.',
  ],
  [
    '未能核实当前模型线路。请用户在 DSH 确认对应插件已加载后再试。',
    'The current model route could not be verified. The user should confirm in DSH that its plugin is loaded; then try again.',
  ],
  [
    '宿主缺少桥接所需的安全接口。请用户检查 DSH 版本与插件状态。',
    'The host lacks a security API the bridge needs. The user should check the DSH version and the plugin status.',
  ],
  [
    '请求在进入执行前被宿主丢弃，没有发出。请确认会话状态后再试。',
    'The request was discarded by the host before execution and was not sent. Check session status and try again.',
  ],
  [
    '桥接不接受斜杠控制指令。请改用普通文本提交。',
    'Bridge does not accept slash control commands. Submit plain text instead.',
  ],
  [
    '请求内容不符合格式要求（仅支持长度上限内的纯文本）。请修正后再提交。',
    'Request payload is invalid (only plain text within the length limit is supported). Fix and submit again.',
  ],
  [
    '未能确认撤回排队消息，结果待核实。请用户先在 DSH 当前会话核对，不要重发。',
    'Could not confirm that the queued message was withdrawn, so the outcome needs review. Do not resubmit. The user should check the current DSH session first.',
  ],
  [
    '该线路的密钥无效或已失效（HTTP 401），已暂停。不要自动重发；请用户到 DSH 设置检查密钥并点 ↻ 刷新。',
    'The API key for this route is invalid or expired (HTTP 401), so the route is paused. Do not resubmit automatically. The user should check the key in DSH Settings and click ↻ Refresh.',
  ],
  [
    '该线路需要付款或余额不足（HTTP 402），已暂停。不要自动重发；请用户在服务商充值，或在 DSH 切换其他可用订阅线路。',
    'This route requires payment or has insufficient balance (HTTP 402), so it is paused. Do not resubmit automatically. The user should top up with the provider or switch to another available subscription route in DSH.',
  ],
  [
    '该线路账户没有权限（HTTP 403），已暂停。不要自动重发；请用户在 DSH 检查账户权限或切换其他可用订阅线路。',
    'The account for this route lacks permission (HTTP 403), so the route is paused. Do not resubmit automatically. The user should check the account permissions or switch to another available subscription route in DSH.',
  ],
  [
    '当前地区或网络不可用，已暂停该线路。不要自动重发；请用户检查网络或代理地区设置，或在 DSH 切换其他可用订阅线路。',
    'The current region or network is unavailable, so this route is paused. Do not resubmit automatically. The user should check the network or proxy region settings, or switch to another available subscription route in DSH.',
  ],
  [
    '该线路未找到对应模型（HTTP 404），已暂停。不要自动重发；请用户到 DSH「设置 → 模型」核对模型名并点 ↻ 刷新恢复。',
    'The model was not found on this route (HTTP 404), so the route is paused. Do not resubmit automatically. The user should check the model name in DSH "Settings → Models" and click ↻ Refresh.',
  ],
  [
    '上游线路触发限流（HTTP 429），已进入冷却。不要自动重发；请用户等冷却结束，先在 DSH 核对已有步骤，再决定是否重新发起。',
    'The upstream route hit a rate limit (HTTP 429) and is cooling down. Do not resubmit automatically. After the cooldown, the user should check in DSH what already ran, then decide whether to start a new job.',
  ],
  [
    '上游线路触发限流，已进入冷却。不要自动重发；请用户等冷却结束，先在 DSH 核对已有步骤，再决定是否重新发起。',
    'The upstream route hit a rate limit and is cooling down. Do not resubmit automatically. After the cooldown, the user should check in DSH what already ran, then decide whether to start a new job.',
  ],
  [
    '上游订阅额度已用尽。不要重发；请用户先在 DSH 核对已有步骤，再等额度重置，或切换其他订阅线路。',
    'The upstream subscription quota is used up. Do not resubmit. The user should check in DSH what already ran, then wait for the quota to reset or switch to another subscription route there.',
  ],
  [
    '上游响应超时（HTTP 408），结果未知。请用户先在 DSH 核对是否已有输出，不要重发。',
    'The upstream response timed out (HTTP 408), so the outcome is unknown. Do not resubmit. The user should check in DSH whether there is any output.',
  ],
  [
    '上游网关超时（HTTP 504），结果未知。请用户先在 DSH 核对是否已有输出，不要重发。',
    'The upstream gateway timed out (HTTP 504), so the outcome is unknown. Do not resubmit. The user should check in DSH whether there is any output.',
  ],
  [
    '上游响应超时，结果未知。请用户先在 DSH 核对是否已有输出，不要重发。',
    'The upstream response timed out, so the outcome is unknown. Do not resubmit. The user should check in DSH whether there is any output.',
  ],
  [
    '上游服务内部异常（HTTP 500）。请用户先在 DSH 核对已有步骤，不要自动重发。',
    'The upstream service had an internal error (HTTP 500). Do not resubmit automatically. The user should check in DSH what already ran.',
  ],
  [
    '上游网关异常（HTTP 502）。请用户先在 DSH 核对已有步骤，不要自动重发。',
    'The upstream gateway had an error (HTTP 502). Do not resubmit automatically. The user should check in DSH what already ran.',
  ],
  [
    '上游服务暂时不可用（HTTP 503）。请用户先在 DSH 核对已有步骤，不要自动重发。',
    'The upstream service is temporarily unavailable (HTTP 503). Do not resubmit automatically. The user should check in DSH what already ran.',
  ],
  [
    '上游服务暂时不可用。请用户先在 DSH 核对已有步骤，不要自动重发。',
    'The upstream service is temporarily unavailable. Do not resubmit automatically. The user should check in DSH what already ran.',
  ],
  [
    '输入超过模型上下文长度上限。请精简任务文本或新开会话后再提交。',
    'Input exceeded the model context window limit. Shorten the task text or start a new session before submitting.',
  ],
  [
    '上游连接在确认结束前断开，结果未知。请用户先在 DSH 核对是否已有输出，不要重发。',
    'The upstream connection closed before completion was confirmed, so the outcome is unknown. Do not resubmit. The user should check in DSH whether there is any output.',
  ],
  [
    '执行进程已断开，本任务没有发出。请用户重启 Bridge 后再提交。',
    'The worker process disconnected, so this job was not sent. The user should restart Bridge; submit again after that.',
  ],
  [
    '执行进程握手失败，本任务没有发出。请用户检查本地运行环境后重启 Bridge。',
    'The worker process handshake failed, so this job was not sent. The user should check the local runtime environment and restart Bridge.',
  ],
  [
    'Bridge 启动失败。请导出本报告，检查安装与运行环境。',
    'Bridge failed to start. Export this report and check your installation and runtime environment.',
  ],
  [
    '线路信息暂时读不到。请先按原任务号查看任务本身，稍后再查线路，不要因此重发任务。',
    'Route information is temporarily unavailable. Check the job itself by original job ID and query the route later; do not resubmit the job because of this.',
  ],
  [
    '线路请求被拒绝。请确认会话空闲、线路选择有效。',
    'Route request was refused. Confirm the session is idle and the route selection is valid.',
  ],
  [
    '订阅视图无效，读不到线路。请用户在 DSH 查看 Smart Flash 状态。',
    'The subscription view is invalid, so routes could not be read. The user should check the Smart Flash status in DSH.',
  ],
  [
    '本回合在执行中失败，已发出的内容不会重放。不要自动重发；请用户在 DSH 查看失败原因，再决定是否重新发起。',
    'This turn failed while running. What was already sent is not replayed. Do not resubmit automatically. The user should check the reason in DSH, then decide whether to start a new job.',
  ],
  [
    '执行端拒绝了本次请求（没有发出，或在发出前被拦下）。请用户在 DSH 核对该会话的模型与线路设置。',
    'The runner refused this request (it was not sent, or was stopped before sending). The user should check the model and route settings of the session in DSH.',
  ],
  [
    '执行端出错。请用户在 DSH 查看会话状态；结果不明时不要重发。',
    'The runner reported an error. The user should check the session in DSH. Do not resubmit if the outcome is unknown.',
  ],
  [
    '队列已满，本任务未登记（不占请求号）。等现有任务结束后，用原请求号和相同文本再交。',
    'Queue is full and this job was not recorded (request ID remains unused). Wait for active jobs to finish, then submit again with the original request ID and text.',
  ],
  [
    '等会话空闲超过了时限，没有发出。要继续，请换一个新的请求号再交。',
    'Timed out waiting for the session to become idle, so nothing was sent. Submit again with a new request ID if you still want to run it.',
  ],
  [
    '该会话上一个任务的结果不明。请用户先在 DSH 核实并确认停止，不要重发。',
    'The outcome of the previous job in this session is unknown. Do not resubmit. The user should check it in DSH and confirm that it has stopped.',
  ],
  [
    '任务结束，但没有可公开的结果。请用户在 DSH 会话中核对回答，不要重发。',
    'The job finished without a result that can be shown. Do not resubmit. The user should check the reply in the DSH session.',
  ],
  [
    '执行端没有给出确认的回答，结果不明。请用户在 DSH 核对，不要重发。',
    'The runner gave no confirmed answer, so the outcome is unknown. Do not resubmit. The user should check in DSH.',
  ],
  [
    '取消没有得到执行端确认，任务可能仍在运行。请用户在 DSH 核对并确认停止，不要重发。',
    'The runner did not confirm the cancellation, so the job may still be running. Do not resubmit. The user should check in DSH and confirm that it has stopped.',
  ],
  [
    '任务超时，停止也没有得到确认。请用户在 DSH 核对实际状态，不要重发。',
    'The job timed out, and stopping it was not confirmed. Do not resubmit. The user should check its actual state in DSH.',
  ],
  [
    'Bridge 重启前任务仍在进行，结果不明。请用户在 DSH 核对，不要重发。',
    'The job was still running when Bridge restarted, so the outcome is unknown. Do not resubmit. The user should check in DSH.',
  ],
  [
    'Bridge 关闭时任务仍在执行，结果不明。请用户在 DSH 核对，不要重发。',
    'The job was still running when Bridge closed, so the outcome is unknown. Do not resubmit. The user should check in DSH.',
  ],
  [
    '连接断开时任务仍在执行，结果不明。请用户在 DSH 核对，不要重发。',
    'The job was still running when the connection dropped, so the outcome is unknown. Do not resubmit. The user should check in DSH.',
  ],
  [
    '授权撤回时任务仍在执行，结果不明。请用户在 DSH 核对，不要重发。',
    'The job was still running when the authorization was revoked, so the outcome is unknown. Do not resubmit. The user should check in DSH.',
  ],
  [
    '执行进程退出时任务仍在执行，结果不明。请核对实际结果，不要重发。',
    'The job was still running when the worker process exited and its outcome is uncertain. Check the actual result; do not resubmit.',
  ],
  [
    '执行进程没有确认停止。请核对实际结果，不要重发。',
    'The worker process did not confirm stopping. Check the actual result; do not resubmit.',
  ],
  [
    '任务超时，已确认停止。不要自动重发；如仍需要，请用户先在 DSH 查看已执行的部分，再决定是否重新发起。',
    'The job timed out and is confirmed stopped. Do not resubmit automatically. If it is still needed, the user should check in DSH what already ran, then decide whether to start a new job.',
  ],
  [
    '任务在发出前已取消，没有执行。原请求号只能查回这张回执。如仍需要，请用新请求号提交。',
    'Job was cancelled before being sent and did not run. The original request ID only returns this receipt; use a new request ID if still needed.',
  ],
  [
    '连接状态已变化，本次未解除任何暂停。请刷新列表核对后再操作。',
    'Connection state changed, so no pause was lifted. Refresh the list and verify before acting again.',
  ],
  [
    '该线路订阅额度已用完。请用户等额度恢复，或在 DSH 换用其他可用线路。',
    'The subscription quota of this route is used up. The user should wait for the reset or switch to another available route in DSH.',
  ],
  // diagnostics.ts METER_ROWS strings
  [
    '该线路密钥无效或已失效，已暂停。请用户到 DSH「设置 → 模型」检查密钥并点 ↻ 刷新。',
    'The API key for this route is invalid or expired, so the route is paused. The user should check the key in DSH "Settings → Models" and click ↻ Refresh.',
  ],
  [
    '该线路需要付款或余额不足，已暂停。请用户在服务商充值，或在 DSH 换用其他可用线路。',
    'This route requires payment or has insufficient balance, so it is paused. The user should top up with the provider or switch to another available route in DSH.',
  ],
  [
    '该线路账户没有权限，已暂停。请用户在 DSH 检查账户权限或换用其他可用线路。',
    'The account lacks permission for this route, so the route is paused. The user should check the account permissions or switch to another available route in DSH.',
  ],
  [
    '该线路当前地区不可用，已暂停。请用户检查网络或代理地区设置，或在 DSH 换用其他可用线路。',
    'This route is unavailable in the current region, so it is paused. The user should check the network or proxy region settings, or switch to another available route in DSH.',
  ],
  [
    '该线路未找到对应模型，已暂停。请用户到 DSH「设置 → 模型」核对模型名并点 ↻ 刷新恢复。',
    'The model was not found on this route, so the route is paused. The user should check the model name in DSH "Settings → Models" and click ↻ Refresh.',
  ],
  [
    '该线路上游暂时故障。请稍后再查，或请用户在 DSH 换用其他可用线路。',
    'This route has a temporary upstream fault. Check again later, or the user should switch to another available route in DSH.',
  ],
  [
    '该线路已到保护线，暂不继续派单。请用户等额度窗口恢复，或在 DSH 换用其他可用线路。',
    'This route has reached its protection line and takes no new jobs for now. The user should wait for the quota window to reset or switch to another available route in DSH.',
  ],
  [
    '该线路订阅额度已用完。请用户等额度窗口恢复，或在 DSH 换用其他可用线路。',
    'The subscription quota of this route is used up. The user should wait for the quota window to reset or switch to another available route in DSH.',
  ],
  [
    '该线路尚未配置供应商或凭据。请用户在 DSH 的 Smart Flash 设置中核对。',
    'No provider or credentials are configured for this route. The user should check the Smart Flash settings in DSH.',
  ],
  [
    '该线路触发限流（429），正在冷却中。请稍后再试。',
    'This route hit a rate limit (429) and is cooling down. Please try again later.',
  ],
  [
    '用量查询超时，暂按不可用处理。请稍后再查。',
    'Usage meter check timed out; treating route as unavailable for now. Check again later.',
  ],
  [
    '该线路尚未配置订阅凭据。请在 DSH 的 Smart Flash 设置中配置。',
    'Subscription credentials are not configured for this route yet. Configure them in DSH Smart Flash settings.',
  ],
  [
    '该线路的用量暂时读不到，暂按不可用处理。请稍后再查。',
    'Usage for this route is temporarily unreadable; treating as unavailable for now. Check again later.',
  ],
  [
    '该线路的内含额度未知，暂按不可用处理。请在 DSH 核对订阅用量。',
    'Included quota for this route is unknown; treating as unavailable for now. Check subscription usage in DSH.',
  ],
  [
    '该线路的内含额度不足。请用户等额度窗口恢复，或在 DSH 换用其他可用线路。',
    'Not enough included quota is left on this route. The user should wait for the quota window to reset or switch to another available route in DSH.',
  ],
  [
    '尚未确认 Flash 1214 快照。请在 DSH 核对该线路的模型配置。',
    'Flash 1214 snapshot is not yet confirmed. Verify the model configuration for this route in DSH.',
  ],
  [
    '供应商没有配置该模型。请在 DSH 的接入设置中核对。',
    'The provider does not have this model configured. Check provider settings in DSH.',
  ],
  [
    '供应商配置已变化。请在 DSH 重新核对接入设置。',
    'Provider configuration has changed. Re-check provider settings in DSH.',
  ],
  [
    '供应商配置无效。请在 DSH 的接入设置中修正。',
    'Invalid provider configuration. Fix it in DSH provider settings.',
  ],
  [
    '供应商地址不在允许范围内，已拒绝使用。请在 DSH 核对接入设置。',
    'Provider URL is outside the allowed scope and was rejected. Check provider settings in DSH.',
  ],
  [
    '这条付费线路未启用。请用户在 DSH 选用订阅线路。',
    'This paid route is not enabled. The user should choose a subscription route in DSH.',
  ],
  [
    '该线路余额不足，已暂停。请用户在服务商充值，或在 DSH 换用其他可用线路。',
    'This route has insufficient balance, so it is paused. The user should top up with the provider or switch to another available route in DSH.',
  ],
  [
    '该线路需要付款或余额不足（402），已暂停。请用户在服务商充值，或在 DSH 换用其他可用线路。',
    'This route requires payment or has insufficient balance (402), so it is paused. The user should top up with the provider or switch to another available route in DSH.',
  ],
  [
    '该线路未找到对应模型（404），已暂停。请用户到 DSH「设置 → 模型」核对模型名，改好后点 ↻ 刷新恢复。',
    'The model was not found on this route (404), so the route is paused. The user should fix the model name in DSH "Settings → Models" and click ↻ Refresh.',
  ],
  // diagnostics.ts TEXT strings
  [
    '配对正等待本人确认。请本人在 DSH「桥接」面板输入客户端显示的配对码。',
    'Pairing awaits confirmation by the user. Ask the user to enter the pairing code shown by the client in the DSH "Bridge" panel.',
  ],
  [
    '没有检测到运行中的 DSH 订阅宿主。请先打开 DSH Desktop 并启用 Smart Flash，再配对。',
    'No running DSH subscription host detected. Open DSH Desktop and enable Smart Flash before pairing.',
  ],
  [
    '无法确认 DSH 宿主是否在运行。请在 DSH 中确认 Smart Flash 已启用，再配对。',
    'Could not confirm whether the DSH host is running. Verify Smart Flash is enabled in DSH before pairing.',
  ],
  ['DSH 宿主正在启动。请稍候再查。', 'DSH host is starting up. Please check again shortly.'],
  ['DSH Host 尚未就绪。请在 DSH「桥接」面板查看宿主状态。', 'DSH host is not ready yet. Check host status in the DSH "Bridge" panel.'],
  [
    'DSH 宿主当前不可用。请确认 DSH 已打开，且 Smart Flash 与该会话的桥接都已启用。',
    'DSH host is currently unavailable. Confirm DSH is open and both Smart Flash and Bridge for this session are enabled.',
  ],
  [
    '无法确认连接是否可用（检查超时或失败）。请稍后再查连接状态；不要因此重发任务。',
    'Could not confirm whether the connection is usable (the check timed out or failed). Check the connection status again later; do not resubmit any job because of this.',
  ],
  [
    'Smart Flash 执行能力未载入，不能执行任务。请在 DSH 中启用 Smart Flash 插件。',
    'Smart Flash execution capability is not loaded, so jobs cannot run. Enable the Smart Flash plugin in DSH.',
  ],
  [
    '独立执行进程已断开。请重启 Bridge，然后先按原任务号查询，不要重发。',
    'The independent worker process disconnected. Restart Bridge, then check by original job ID first; do not resubmit.',
  ],
  [
    '任务在排队，尚未发出。请稍后按原任务号查询，不要重复提交。',
    'Job is queued and not yet dispatched. Query later by original job ID; do not resubmit.',
  ],
  [
    '任务在等待审批、回复或额度恢复。请在 DSH 查看等待原因。',
    'Job is waiting for approval, reply, or quota recovery. Check the wait reason in DSH.',
  ],
  [
    '任务在等待工具返回。请稍后按原任务号查询。',
    'Job is waiting for a tool response. Query later by original job ID.',
  ],
  [
    '任务正在输出。请稍后按原任务号查询结果。',
    'Job is streaming output. Query later by original job ID for the result.',
  ],
  [
    '任务已发出，还没有首个有效输出。请稍后按原任务号查询，不要重复提交。',
    'The job was sent and has no first output yet. Check later by original job ID; do not resubmit.',
  ],
  [
    '任务正在执行。请稍后按原任务号查询，不要重复提交。',
    'The job is running. Check later by original job ID; do not resubmit.',
  ],
  [
    '任务已有一段时间没有实质进展（心跳不算进展）。请在 DSH 查看会话是否卡住；需要停止时手动取消，不要重发。',
    'Job has made no substantive progress for a while (heartbeats excluded). Check whether the session is stuck in DSH and cancel manually if needed; do not resubmit.',
  ],
  [
    '任务已超过截止时间仍未结束。请先在 DSH 核对实际状态，不要重发。',
    'Job passed its deadline without finishing. Check actual status in DSH first; do not resubmit.',
  ],
  [
    '执行连接没有确认，任务可能仍在运行。请先在 DSH 核对实际状态，不要重发。',
    'Execution connection is unconfirmed and the job may still be running. Check actual status in DSH first; do not resubmit.',
  ],
  [
    '已请求取消，正在等待执行端确认停止。不要重复提交。',
    'Cancellation requested; waiting for runner confirmation. Do not resubmit.',
  ],
  [
    '取消迟迟没有得到确认。请在 DSH 核对任务是否仍在运行，必要时人工停止，不要重发。',
    'Cancellation has not been confirmed. Check in DSH whether the job is still running and stop it manually if needed; do not resubmit.',
  ],
  [
    '任务失败。请在 DSH 查看失败原因，再人工决定是否重新发起。',
    'Job failed. Check the failure reason in DSH before manually deciding whether to start a new job.',
  ],
  [
    '任务已停下。停下之前做过的部分不会撤回，要重做，先请用户到 DSH 核对。',
    'Job stopped. Earlier actions are not reverted; check DSH before starting again.',
  ],
  [
    '任务结果不明：可能已执行，也可能没有。请在 DSH 核对实际结果，不要重发。',
    'Job outcome is uncertain: it may or may not have executed. Check actual results in DSH; do not resubmit.',
  ],
  ['本人已确认停止，结果仍不明。不要重发原任务。', 'Owner confirmed stop; outcome remains uncertain. Do not resubmit the original job.'],
  ['所选线路当前不可用。请在 DSH 查看订阅状态，或改选其他线路。', 'The selected route is currently unavailable. Check subscription status in DSH or choose another route.'],
  ['两条订阅线路当前都不可用。请在 DSH 查看订阅状态。', 'Both subscription routes are currently unavailable. Check subscription status in DSH.'],
  ['连接正常。需要时可按原任务号查询任务。', 'Connection is healthy. Query jobs by original job ID when needed.'],
  ['连接正常（只读）。需要发送时，请本人重新配对并允许发送。', 'Connection is healthy (read-only). Re-pair with send permission enabled if you need to submit jobs.'],
  [
    'DSH 端连接位已满，这个对话暂时连不上。请关掉几个不用的 T3 对话后再试，不用重新配对。',
    'DSH connection slots are full, so this conversation cannot connect right now. Close a few unused T3 conversations and try again without re-pairing.',
  ],
  [
    '出现无法识别的错误。请导出本报告供排查；结果不明时不要重发。',
    'An unrecognized error occurred. Export this report for troubleshooting; do not resubmit if the outcome is uncertain.',
  ],
  [
    '信息不足，无法判断问题所在。请先确认 Bridge 工具已载入，再查询连接状态。',
    'Insufficient information to determine the issue. Confirm Bridge tools are loaded first, then check connection status.',
  ],

  // desktop-client.ts, job-api.ts, liveness.ts and runner.ts: fixed sentences in a reply
  ['这个会话已经连着另一个 T3，请用户先断开。', 'Another T3 is already connected to this session. Ask the user to disconnect it first.'],
  ['另一个配对在等本人确认，请稍后再试。', 'Another pairing is waiting for the user to confirm. Try again later.'],
  ['用户已接手该工作会话，本任务未发出。请用 sessionId:"new" 另开工作会话，把需要的上文写进 text，换新请求号再交。',
    'The user has taken over this work session, so the job was not sent. Open another one with sessionId:"new", put the context it needs in text, and submit with a new requestId.'],
  ['任务已完成（终态），无需操作。', 'Job completed. No action needed.'],
  ['任务已失败（终态）。如需再次执行，请先确认失败原因再人工重新发起，切勿自动重发。', 'Job failed. To run it again, find the cause first and leave the restart to a person; never resend it automatically.'],
  ['任务已停下（终态）。停下之前做过的部分不会撤回，要重做，先请用户到 DSH 核对。', 'Job stopped. What it did before stopping is not undone; before redoing it, ask the user to check in DSH.'],
  ['这条任务已确认停止，执行结果仍不明。请勿重发。', 'This job is confirmed stopped, but its outcome is still unknown. Do not resend it.'],
  ['结果不确定：任务可能已经执行。不要重发（可能重复执行）。请用户在 DSH 打开该会话核对这条任务的回答；处理前这个会话的新任务会被拒绝。',
    'Outcome unknown: the job may have run. Do not resend it (it could run twice). Ask the user to open the session in DSH and check the reply to this job; until that is settled, new jobs for this session are refused.'],
  ['排队中，尚未开始执行，无需操作。', 'Queued, not started yet. No action needed.'],
  ['正在取消，等待执行端确认结束。', 'Cancelling; waiting for confirmation that it has ended.'],
  ['运行中（时间信息不足，暂无法判断是否停滞）。', 'Running (not enough timing data to tell whether it has stalled).'],
  ['等待确认（当前无前端窗口）：任务正在 DSH 等待用户审批工具调用，但当前没有已连接的 DSH 前端窗口，请用户先打开 DSH 窗口处理；不要重发。',
    'Waiting for confirmation (no DSH window open): the job needs the user to approve a tool call in DSH, but no DSH window is connected. Ask the user to open a DSH window first; do not resend.'],
  ['等待确认（当前无前端窗口）：任务正在 DSH 等待用户回答问题，但当前没有已连接的 DSH 前端窗口，请用户先打开 DSH 窗口处理；不要重发。',
    'Waiting for confirmation (no DSH window open): the job needs the user to answer a question in DSH, but no DSH window is connected. Ask the user to open a DSH window first; do not resend.'],
  ['等待确认（当前无前端窗口）：任务正在 DSH 等待用户确认弹窗，但当前没有已连接的 DSH 前端窗口，请用户先打开 DSH 窗口处理；不要重发。',
    'Waiting for confirmation (no DSH window open): the job needs the user to respond to a prompt in DSH, but no DSH window is connected. Ask the user to open a DSH window first; do not resend.'],
  ['正在等待用户在 DSH 弹窗里批准或拒绝工具调用；已提交的任务按原任务号查状态，不要重发。',
    'Waiting for the user to approve or deny a tool call in the DSH prompt. Check submitted jobs by original job ID; do not resend.'],
  ['正在等待用户在 DSH 弹窗里回答问题；已提交的任务按原任务号查状态，不要重发。',
    'Waiting for the user to answer a question in the DSH prompt. Check submitted jobs by original job ID; do not resend.'],
  ['正在等待用户在 DSH 弹窗里确认；已提交的任务按原任务号查状态，不要重发。',
    'Waiting for the user to respond to the DSH prompt. Check submitted jobs by original job ID; do not resend.'],

  // subscription-cli.ts parameter errors
  ['--profile 缺少配置名称。', '--profile is missing a profile name.'],
  ['--workspace 缺少绝对路径参数。', '--workspace is missing its absolute path value.'],
  ['包含未识别的参数。', 'Unknown option or argument.'],
  ['不支持多余的位置参数。', 'Extra positional arguments are not supported.'],
  ['同一个参数只能指定一次。', 'Each option can only be specified once.'],
  ['--profile 需与 --remembered 一起使用。', '--profile must be used together with --remembered.'],
  ['--workspace 需要有效的绝对目录路径。', '--workspace needs a valid absolute directory path.'],
  ['--workspace 需与 --remembered 一起使用。', '--workspace must be used together with --remembered.'],
  ['--lang 只支持 en 或 zh。', '--lang only accepts en or zh.'],
  ['--lang 缺少语言参数（zh 或 en）。', '--lang is missing a language value (zh or en).'],
  ['INVALID_PROFILE', 'Invalid --profile name.'],
])

/**
 * Sentences the plugin builds from times, counts and names (liveness.ts, runner.ts, safe-event.ts, live-service.ts), piece by
 * piece and in this order. One that keeps any Chinese is not known here and is passed on as it came.
 */
const PLUGIN_PIECES: readonly (readonly [RegExp, string])[] = [
  // How a job is doing
  [/^运行中，最近一次实质进展：刚刚。$/, 'Running. Last real progress: just now.'],
  [/^运行中，最近一次实质进展：(.+)前。$/, 'Running. Last real progress: $1 ago.'],
  [/^运行中，启动后暂无实质进展（刚刚启动）。$/, 'Running. No real progress yet (just started).'],
  [/^运行中，启动后暂无实质进展（(.+)前启动）。$/, 'Running. No real progress yet (started $1 ago).'],
  [/^已 (.+)没有实质进展（阈值 (.+)）。建议查看最新输出或日志确认是否卡住；如需停止，请手动取消。$/,
    'No real progress for $1 (threshold $2). Check the latest output or log to see whether it is stuck; to stop it, cancel the job.'],
  [/^已请求取消，但已 (.+)没有任何进展（阈值 (.+)），取消可能卡住。请勿自动重发取消请求；请先核对任务实际状态，必要时人工终止。$/,
    'Cancellation was requested, but nothing has moved for $1 (threshold $2), so it may be stuck. Do not resend the cancel request automatically. Check the actual state of the job first; a person can end it if needed.'],
  [/^无法识别的任务状态「(.*)」，按状态不确定处理。请勿自动重发，请先核对实际状态。$/,
    'Unrecognized job state "$1"; its outcome is treated as unknown. Do not resend it automatically. Check its actual state first.'],
  [/^已超过截止时间 (.+?)，任务仍在排队/, '$1 past the deadline and still queued'],
  [/^已超过截止时间 (.+?)，任务仍未结束/, '$1 past the deadline and still not finished'],
  [/（仍在等待权限审批）/, ' (waiting for a permission approval)'],
  [/（仍在等待你的回复）/, ' (waiting for a reply from the user)'],
  [/（仍在等待订阅线路空出）/, ' (waiting for a free subscription route)'],
  [/（仍在等待用户当前这一轮结束）/, ' (waiting for the current turn of the user to end)'],
  [/。请勿自动重发：任务实际可能已在执行或已完成，请先核对实际状态，再决定是否人工处理。$/,
    '. Do not resend it automatically: it may be running or already done. Check its actual state first, then decide whether a person should step in.'],
  // Why it waits
  [/DeepSeek 官方 API/, 'DeepSeek Official API'],
  [/阿里云百炼/, 'Alibaba Cloud Model Studio'],
  [/火山方舟/, 'Volcengine Ark'],
  [/硅基流动/, 'SiliconFlow'],
  [/^订阅线路 限流/, 'The subscription route 限流'],
  [/^等 订阅线路 /, '等 a subscription route '],
  [/^前面几笔正同时在跑，名额满了，轮到就开新会话，/, 'Earlier jobs fill all parallel slots; a new session opens when it is the turn of this job. Waiting ('],
  [/^在等用户当前这一轮结束，/, 'Waiting for the current turn of the user to end ('],
  [/^等 (.+) 空出名额，/, 'Waiting for a free slot on $1 ('],
  [/^等 (.+) 查完额度，/, 'Waiting for the quota check on $1 ('],
  [/^等 (.+) 额度重置，/, 'Waiting for the quota on $1 to reset ('],
  [/^(.+) 限流，恢复后自动继续，不用重派，/, '$1 is rate limited. The job continues by itself afterwards; do not send it again. Waiting ('],
  [/已等 (\d+) 秒/, '$1 s so far'],
  [/，最多再等 (\d+) 秒/, ', at most $1 s more'],
  [/。正在排队，不是卡住；要停可以直接取消。$/, '). It is queued, not stuck; to stop it, just cancel it.'],
  // Where the rest of a long answer is
  [/^输出已截断：/, 'Output truncated: '],
  [/^批量回执超过 512 KiB 回传上限已省略，请用 bridge_status\(\{id\}\) 按单任务号取回完整结果。$/,
    'Left out because the batch reply went over the 512 KiB limit. Get the full result with bridge_status({id}), one job at a time.'],
  [/^批量回执超过 512 KiB 回传上限已省略，且/, 'Left out because the batch reply went over the 512 KiB limit; in addition, '],
  [/模型达到单轮长度上限，可带同一 sessionId 续问获取后续内容。$/, 'the model reached its length limit for one turn. Follow up with the same sessionId to get the rest.'],
  [/模型达到单轮长度上限；请用 bridge_status\(\{id\}\) 单查已生成部分，可带同一 sessionId 续问获取后续内容。$/,
    'the model reached its length limit for one turn. Get what was generated with bridge_status({id}) alone, and follow up with the same sessionId to get the rest.'],
  [/模型达到单轮长度上限(?:，且|、)/, 'the model reached its length limit for one turn, and '],
  [/原文约 ([\d,]+) 字，这里给了 ([\d,]+) 字，回传上限 ([\d,]+) 字/, 'the original has about $1 characters, $2 of them are given here, and the reply limit is $3'],
  [/原文约 ([\d,]+) 字、回传上限 ([\d,]+) 字/, 'the original has about $1 characters and the reply limit is $2'],
  [/超过 ([\d,]+) 字回传上限/, 'the answer is over the reply limit of $1 characters'],
  [/；用 bridge_status\(\{id\}\) 单查只能取回前 ([\d,]+) 字，/, '. bridge_status({id}) alone returns only the first $1 characters；'],
  [/；用 bridge_status\(\{id\}\) 单查只能取回截断后的部分，/, '. bridge_status({id}) alone returns only the truncated part；'],
  [/；剩下的请用户到 DSH 那个会话看，或用同一个 sessionId 追问，让它分段发来或写进文件。$/,
    '. Ask the user to read the rest in that DSH session, or follow up with the same sessionId and have it sent in parts or written to a file.'],
  [/；请用户到 DSH 那个会话看已生成部分，并用同一个 sessionId 追问后续内容，让它分段发来或写进文件。$/,
    '. Ask the user to read what was generated in that DSH session, and follow up with the same sessionId to have the rest sent in parts or written to a file.'],
  // Who changed the route
  [/^T3 在 (\d\d:\d\d) 改为/, 'At $1, T3 switched to '],
  [/^用户在 (\d\d:\d\d) 改为/, 'At $1, the user switched to '],
  [/^在 (\d\d:\d\d) 改为/, 'At $1, switched to '],
  [/自动选路$/, 'auto routing'],
  [/只用 (.+)$/, '$1 only'],
  // Durations
  [/(\d+) 小时/g, '$1 h'],
  [/(\d+) 分钟?/g, '$1 min'],
  [/(\d+) 秒/g, '$1 s'],
]
const CJK = /[\u3000-\u303f\u4e00-\u9fff\uff00-\uffef]/

function plural(count: string, singular: string, pluralWord: string): string {
  return count === '1' ? `${count} ${singular}` : `${count} ${pluralWord}`
}

function translateSingle(text: string): string {
  // Plugins before 0.6.0 left out who opens the window.
  const exact = EXACT_EN.get(text) ?? EXACT_EN.get(text.replace('请先打开 DSH 窗口处理', '请用户先打开 DSH 窗口处理'))
  if (exact !== undefined) return exact

  let m: RegExpMatchArray | null

  // MCP loaded summary line
  m = /^MCP 已载入 · (\d+) 个工具(?: · (.+))?$/.exec(text)
  if (m) {
    return `MCP loaded · ${plural(m[1]!, 'tool', 'tools')}${m[2] ? ` · ${m[2]}` : ''}`
  }

  // Review & parallel summary lines
  m = /^待核实工作会话：(\d+) 个（请先在 DSH 核实再接着问旧会话；新任务照常可派）。$/.exec(text)
  if (m) {
    return `Work sessions awaiting review: ${m[1]} (review in DSH before following up on old sessions; new jobs can still be submitted).`
  }
  m = /^待核实工作会话：(\d+) 个（请先在 DSH 核实）。$/.exec(text)
  if (m) {
    return `Work sessions awaiting review: ${m[1]} (review in DSH first).`
  }
  m = /^并行任务：(\d+) 个运行中、(\d+) 个排队中（上限 (\d+)）。$/.exec(text)
  if (m) {
    return `Parallel jobs: ${m[1]} running, ${m[2]} queued (limit ${m[3]}).`
  }

  // A main session can be waiting on a prompt while other workers still accept jobs.
  m = /^(主会话(?:正等用户|等待确认（当前无前端窗口）)[^。；]+)(?:。已有任务按原任务号查，不要换 requestId 重发。独立的新任务可用 sessionId:"new" 另开工作会话。|；另有 (\d+) 个工作会话待核实，接着问旧会话前先请用户核实，不要换 requestId 重发。新任务可用 sessionId:"new" 另开。)$/.exec(text)
  if (m) {
    const prompt = EXACT_EN.get(m[1]!)
    if (prompt) {
      const followUp = m[2]
        ? `${plural(m[2], 'work session awaits', 'work sessions await')} review. The user should review ${m[2] === '1' ? 'it' : 'them'} in DSH before any follow-up on old sessions.`
        : 'Check existing jobs by their original job ID.'
      return `${prompt} ${followUp} Do not resubmit with a new requestId. Independent new jobs can use sessionId:"new".`
    }
  }

  // Dynamic review advice from health-report.ts & doctor.mjs
  m = /^主会话正忙，请等当前回合结束；另有 (\d+) 个工作会话待核实，接着问旧会话前先请用户核实，不要换 requestId 重发。新任务可用 sessionId:"new" 另开。$/.exec(text)
  if (m) {
    return `Main session is busy; wait for the current turn to finish. ${plural(m[1]!, 'work session awaits', 'work sessions await')} review. The user should review ${m[1] === '1' ? 'it' : 'them'} in DSH before any follow-up on old sessions. Do not resubmit with a new requestId. New jobs can use sessionId:"new".`
  }
  m = /^主会话和 (\d+) 个工作会话待核实：请用户在 DSH 主会话点「桥接」，按原任务号核对并本人确认已停再解除，不要换 requestId 重发。独立新任务可用 sessionId:"new" 另开，接着问旧会话前先核实。$/.exec(text)
  if (m) {
    return `Main session and ${plural(m[1]!, 'work session', 'work sessions')} await review. The user should click "Bridge" in the DSH main session, check by original job ID and lift the pause only after confirming they have stopped. Do not resubmit with a new requestId. Independent new jobs can use sessionId:"new"; the user should review old sessions before any follow-up on them.`
  }
  m = /^主会话和 (\d+) 个工作会话待核实：请用户在 DSH 按原任务号核对，确认已停止后再解除暂停，不要重发。$/.exec(text)
  if (m) {
    return `Main session and ${plural(m[1]!, 'work session', 'work sessions')} await review. The user should check them in DSH by original job ID and lift the pause only after confirming they have stopped. Do not resubmit.`
  }
  m = /^已连接且可发单：新任务照常可以派，用 bridge_submit 发单；另有 (\d+) 个工作会话待核实，接着问旧会话前先请用户在 DSH 核实，不要重发。$/.exec(text)
  if (m) {
    return `Connected and ready to send: new jobs can be submitted with bridge_submit; ${plural(m[1]!, 'work session awaits', 'work sessions await')} review. The user should review ${m[1] === '1' ? 'it' : 'them'} in DSH before any follow-up on old sessions. Do not resubmit.`
  }

  // subscription-cli.ts: --workspace does not cover the current folder
  m = /^无法确认当前目录与限定工作区是否匹配（当前目录与限定工作区不匹配或路径不可用），已使用手动配对（限定工作区：([\s\S]+)；当前目录：([\s\S]+)）。$/.exec(text)
  if (m) return `Could not confirm that the current folder is inside the --workspace folder (it is outside, or a path is unavailable). Using manual pairing (workspace: ${m[1]}; current folder: ${m[2]}).`
  m = /^当前目录与限定工作区不匹配，已使用手动配对（限定工作区：([\s\S]+)；当前目录：([\s\S]+)）。$/.exec(text)
  if (m) return `The current folder is outside the --workspace folder. Using manual pairing (workspace: ${m[1]}; current folder: ${m[2]}).`

  // DesktopProbe startup issues with sanitized child stderr tail
  m = /^Bridge 未完成 MCP 握手（子进程输出：([\s\S]+)）。$/.exec(text)
  if (m) {
    return `Bridge did not complete the MCP handshake (child output: ${m[1]}).`
  }
  m = /^未读到 Bridge 工具清单（子进程输出：([\s\S]+)）。$/.exec(text)
  if (m) {
    return `Could not read the Bridge tool list (child output: ${m[1]}).`
  }

  // owner-device.mjs ledger compact summaries
  m = /^预估可裁剪事件：(\d+) 条（未写盘）。$/.exec(text)
  if (m) return `Estimated events to compact: ${m[1]} (no changes written).`
  m = /^已裁剪事件：(\d+) 条。$/.exec(text)
  if (m) return `Compacted events: ${m[1]}.`

  // Dynamic MCP tool failure messages
  m = /^(bridge_[a-z_]+) 未返回有效响应。$/.exec(text)
  if (m) return `${m[1]} did not return a valid response.`
  m = /^(bridge_[a-z_]+) 未能完成。$/.exec(text)
  if (m) return `${m[1]} failed to complete.`

  // Node version guard messages
  m = /^当前 Node 版本为 v([^，]+)，本脚本需要 Node 24 及以上版本（含 node:sqlite）。请改用 DSH 自带的 Node 24 运行（路径：(.+)）。$/.exec(text)
  if (m) {
    const path = m[2]!.replace('<DSH 安装目录>', '<DSH install dir>')
    return `Current Node version is v${m[1]}; this script requires Node 24 or later (including node:sqlite). Please run with DSH's bundled Node 24 (path: ${path}).`
  }
  m = /^当前 Node 版本为 v([^，]+)，本脚本需要 Node 24 及以上版本。请改用 DSH 自带的 Node 24 运行（路径：(.+)）。$/.exec(text)
  if (m) {
    const path = m[2]!.replace('<DSH 安装目录>', '<DSH install dir>')
    return `Current Node version is v${m[1]}; this script requires Node 24 or later. Please run with DSH's bundled Node 24 (path: ${path}).`
  }

  // Interactive pairing code prompt
  m = /^请本人在 (\d+) 分钟内到 DSH「桥接」面板核对并确认配对码：(\d+)$/.exec(text)
  if (m) {
    return `Please verify and confirm the pairing code in the DSH "Bridge" panel within ${m[1]} minutes: ${m[2]}`
  }

  // owner-device.mjs dynamic unreadable-record diagnosis (full path and permission fix)
  m = /^旧授权文件权限过宽（当前不是 0600）：([\s\S]+?)。如确认该文件属于当前用户，可执行 chmod 600 "\1" 修复权限后重新运行 status 复查；也可运行 forget 清除后再重新 remember。本次只读诊断不会自动清除授权，文件仍保持原样。$/.exec(text)
  if (m) {
    return `The existing authorization file has overly broad permissions (not 0600): ${m[1]}. If the file belongs to the current user, run chmod 600 "${m[1]}" to fix permissions and re-run status; or run forget to clear it before running remember again. This read-only check does not clear the authorization, and the file is left as is.`
  }
  m = /^旧授权文件格式损坏（不是有效的 JSON 或字段不完整）：([\s\S]+?)。文件仍保留、未自动清除；可先核对文件内容，或运行 forget 清除后再重新 remember。本次只读诊断不会自动清除授权，文件仍保持原样。$/.exec(text)
  if (m) {
    return `The existing authorization file is malformed (not valid JSON or missing required fields): ${m[1]}. The file is kept and was not cleared automatically; inspect it, or run forget to clear it before running remember again. This read-only check does not clear the authorization, and the file is left as is.`
  }
  m = /^旧授权目录结构异常（符号链接、目录联接或不是普通目录）：([\s\S]+?)。请核对文件状态，或运行 forget 清除后再重新 remember。本次只读诊断不会自动清除授权，文件仍保持原样。$/.exec(text)
  if (m) {
    return `The existing authorization directory has an abnormal structure (symlink, directory junction, or not a plain directory): ${m[1]}. Check the file state, or run forget to clear it before running remember again. This read-only check does not clear the authorization, and the file is left as is.`
  }
  m = /^旧授权目录无法读取或结构异常：([\s\S]+?)。请核对文件状态，或运行 forget 清除后再重新 remember。本次只读诊断不会自动清除授权，文件仍保持原样。$/.exec(text)
  if (m) {
    return `The existing authorization directory is unreadable or has an abnormal structure: ${m[1]}. Check the file state, or run forget to clear it before running remember again. This read-only check does not clear the authorization, and the file is left as is.`
  }
  m = /^旧授权文件无法读取或结构异常：([\s\S]+?)。请核对文件状态，或运行 forget 清除后再重新 remember。本次只读诊断不会自动清除授权，文件仍保持原样。$/.exec(text)
  if (m) {
    return `The existing authorization file is unreadable or has an abnormal structure: ${m[1]}. Check the file state, or run forget to clear it before running remember again. This read-only check does not clear the authorization, and the file is left as is.`
  }
  m = /^旧授权文件结构异常（符号链接、目录联接、非普通文件或硬链接）：([\s\S]+?)。请核对文件状态，或运行 forget 清除后再重新 remember。本次只读诊断不会自动清除授权，文件仍保持原样。$/.exec(text)
  if (m) {
    return `The existing authorization file has an abnormal structure (symlink, directory junction, non-regular file, or hard link): ${m[1]}. Check the file state, or run forget to clear it before running remember again. This read-only check does not clear the authorization, and the file is left as is.`
  }
  m = /^旧授权文件归属或权限异常（不属于当前用户或结构异常）：([\s\S]+?)。请核对文件状态，或运行 forget 清除后再重新 remember。本次只读诊断不会自动清除授权，文件仍保持原样。$/.exec(text)
  if (m) {
    return `The existing authorization file has an ownership or permission anomaly (not owned by the current user or abnormal structure): ${m[1]}. Check the file state, or run forget to clear it before running remember again. This read-only check does not clear the authorization, and the file is left as is.`
  }
  m = /^旧授权文件在读取时已不存在或发生变化：([\s\S]+?)。请重新运行 status 复查；如确认无需保留，可运行 forget 清除后再重新 remember。本次只读诊断不会自动清除授权，文件仍保持原样。$/.exec(text)
  if (m) {
    return `The existing authorization file disappeared or changed while being read: ${m[1]}. Re-run status; if it is no longer needed, run forget to clear it before running remember again. This read-only check does not clear the authorization, and the file is left as is.`
  }

  // Prefixed CLI output lines (if passed directly to localizeCliText)
  if (text.startsWith('下一步：')) return `Next: ${localizeCliText(text.slice('下一步：'.length), 'en')}`
  if (text.startsWith('任务编号：')) return `Job ID: ${text.slice('任务编号：'.length)}`
  if (text.startsWith('错误码：')) return `Error code: ${text.slice('错误码：'.length)}`
  if (text.startsWith('本任务实际派发端点：')) return `Dispatched endpoint: ${text.slice('本任务实际派发端点：'.length)}`
  if (text.startsWith('会话上次使用端点：')) return `Session last endpoint: ${text.slice('会话上次使用端点：'.length)}`
  if (text.startsWith('结果正文：\n')) return `Result body:\n${text.slice('结果正文：\n'.length)}`
  if (text.startsWith('时间线：')) {
    const translatedSteps = text
      .slice('时间线：'.length)
      .split(' → ')
      .map(step => {
        const sm = /^(\+\d+ ms )(.+)$/.exec(step)
        if (sm) return `${sm[1]}${EXACT_EN.get(sm[2]!) ?? sm[2]}`
        return EXACT_EN.get(step) ?? step
      })
    return `Timeline: ${translatedSteps.join(' → ')}`
  }

  const built = PLUGIN_PIECES.reduce((out, [piece, en]) => out.replace(piece, en), text)
  return CJK.test(built) ? text : built
}

/** What desktop-agent.ts puts after an answer that took several rounds. Older plugins say "T3 派的". */
const ROUND_NOTES = /(^|\n\n)---\n\[desktop-agent\] 这一笔在 DSH 里跑了 (\d+) 轮：第 1 轮是(?: T3 派的|收到任务的)那一轮，它派出的子智能体做完后，DSH 叫醒会话接着跑了 (\d+) 轮；上面是第 (\d+) 轮的回答。前面各轮：(?:\n（更早的 (\d+) 轮略）)?((?:\n第 \d+ 轮：.*)*)$/

/** Those notes in English. The words of every round stay as they are; anything not exactly in that form is left alone. `cut`: the end was truncated. */
export function localizeRoundNotes(text: string, cut = false): string {
  const m = ROUND_NOTES.exec(text)
  if (!m) return text
  const [rounds, woken, answer, skipped] = [m[2], m[3], m[4], m[5] ?? 0].map(Number) as [number, number, number, number]
  const lines = m[6]!.split('\n').slice(1).map(line => /^第 (\d+) 轮：(.*)$/.exec(line)!)
  if (woken !== rounds - 1 || lines.some((line, i) => Number(line[1]) !== skipped + i + 1) || (!cut && skipped + lines.length !== answer - 1)) return text
  return [
    `${text.slice(0, m.index)}${m[1]}---`,
    `[desktop-agent] This job took ${rounds} rounds in DSH. Round 1 received the job. After its subagents finished, DSH woke the session for ${plural(m[3]!, 'more round', 'more rounds')}. The answer above is from round ${answer}. Earlier rounds:`,
    ...skipped > 0 ? [`(${plural(m[5]!, 'earlier round', 'earlier rounds')} left out)`] : [],
    ...lines.map(line => `Round ${line[1]}: ${line[2] === '（没有正文）' ? '(no text)' : line[2]}`),
  ].join('\n')
}

/**
 * Localize CLI text according to `locale`.
 * When `locale === 'zh'`, returns `text` untouched byte-for-byte.
 * When `locale === 'en'`, translates known diagnostic/maintenance copy
 * (including composed suffixes such as review counts and version upgrade hints)
 * into natural English.
 */
export function localizeCliText(text: string, locale: CliLocale): string {
  if (locale !== 'en' || typeof text !== 'string' || text.length === 0) return text
  const direct = EXACT_EN.get(text)
  if (direct !== undefined) return direct

  // Strip known composed suffixes in reverse order (upgrade note, review suffix)
  let base = text
  let upgradeEn: string | undefined
  let reviewEn: string | undefined

  if (base.endsWith(UPGRADE_PLUGIN_ZH)) {
    base = base.slice(0, -UPGRADE_PLUGIN_ZH.length)
    upgradeEn = UPGRADE_PLUGIN_EN
  } else if (base.endsWith(UPGRADE_CONNECTOR_ZH)) {
    base = base.slice(0, -UPGRADE_CONNECTOR_ZH.length)
    upgradeEn = UPGRADE_CONNECTOR_EN
  }

  const reviewMatch = REVIEW_SUFFIX_RE.exec(base)
  if (reviewMatch) {
    base = base.slice(0, -reviewMatch[0].length)
    reviewEn = `${plural(reviewMatch[1]!, 'work session also awaits', 'work sessions also await')} review. The user should review ${reviewMatch[1] === '1' ? 'it' : 'them'} in DSH before any follow-up on old sessions.`
  }

  const parts: string[] = []
  if (base.length > 0) parts.push(translateSingle(base))
  if (reviewEn) parts.push(reviewEn)
  if (upgradeEn) parts.push(upgradeEn)
  return parts.join(' ')
}
