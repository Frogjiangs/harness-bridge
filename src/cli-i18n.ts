/**
 * Pure, zero-dependency CLI localization helper for Harness Bridge diagnostic
 * and local maintenance scripts (`doctor.mjs`, `owner-device.mjs`).
 *
 * - Default locale is `'zh'`, returning original Chinese strings untouched
 *   byte-for-byte so every existing CLI contract and test stays 100% compatible.
 * - Supports `--lang en|zh` (and `--lang=en|zh`) plus `HB_LANG=en|zh`.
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
 * Resolve CLI locale from argv (`--lang en|zh` / `--lang=en|zh`) and env (`HB_LANG`).
 * Explicit CLI `--lang` overrides `HB_LANG`; defaults to `'zh'`.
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
  return normalizeCliLocale(env.HB_LANG) ?? 'zh'
}

const UPGRADE_PLUGIN_ZH = 'DSH 里的桥比当前连接器旧，请升级 DSH 里的桥；如果是特意退回旧版，重开 T3 对话就行。'
const UPGRADE_PLUGIN_EN = 'The Bridge plugin in DSH is older than this connector; upgrade Bridge in DSH, or reopen the T3 conversation if you intentionally rolled back.'

const UPGRADE_CONNECTOR_ZH = 'DSH 的桥已经更新，重开这个 T3 对话就能用上新版。'
const UPGRADE_CONNECTOR_EN = 'Bridge in DSH has been updated; reopen this T3 conversation to use the new version.'

const OFFICIAL_BALANCE_ZH = '官方余额开着：订阅满了或用不了时，任务会走官方余额，按量扣费。'
const OFFICIAL_BALANCE_EN = 'Official balance is enabled: when subscriptions are full or unavailable, jobs fall back to official balance with pay-as-you-go charges.'

const REVIEW_SUFFIX_RE = /另有 (\d+) 个工作会话待核实，接着问旧会话前先请用户核实。$/

const DOCTOR_HELP_ZH = `用法：node doctor.mjs [--remembered | DSH完整连接名] [--status 原任务号] [--json] [--export 新文件]
      node doctor.mjs [--remembered | DSH完整连接名] --status 原任务号 --result
      node doctor.mjs DSH完整连接名 --hold

不带参数：只检查 MCP、工具、健康和连接，不发单（需用 DSH 自带 Node 24，按需设置 DSH_HOME）。
--remembered：使用本人已记住的主会话，不输入连接名或配对码；只查状态，不重发。
--status：查询原任务的状态和时间线。--result：单独在终端查看有权读取的结果。
--export：写入不含正文的诊断 JSON。短检查结束即断开。
--hold：stdin/stdout 用于只读 MCP，stderr 接终端核对配对码；关闭输入即断开。`

const DOCTOR_HELP_EN = `Usage: node doctor.mjs [--remembered | <DSH full connection name>] [--status <original job ID>] [--json] [--export <new file>] [--lang en|zh]
       node doctor.mjs [--remembered | <DSH full connection name>] --status <original job ID> --result [--lang en|zh]
       node doctor.mjs <DSH full connection name> --hold [--lang en|zh]

No arguments: checks MCP, tools, health, and connection only without submitting jobs (use DSH's bundled Node 24; set DSH_HOME if needed).
--remembered: uses your remembered primary session without entering a connection name or pairing code; checks status only, never resubmits.
--status: queries the original job's status and timeline. --result: displays an authorized job result directly in an interactive terminal.
--export: writes diagnostic JSON without message body text. Short checks disconnect automatically when finished.
--hold: serves read-only MCP over stdin/stdout while stderr connects to the terminal for pairing code verification; closes when stdin ends.
--lang en|zh: sets output language (or set env HB_LANG=en|zh; defaults to zh).`

const OWNER_EXIT_WIN_ZH = '请在 DSH 里从「应用 → 退出」正常退出（只关窗口只是缩到托盘，缩到托盘后需从托盘菜单选「退出 DeepSeek Harness」）。'
const OWNER_EXIT_POSIX_ZH = '请在 DSH 里从「应用 → 退出」正常退出（只关窗口可能仍在托盘或后台驻留，请确认彻底退出 DeepSeek Harness）。'
const OWNER_EXIT_WIN_EN = 'Exit DSH cleanly via "App -> Quit" (closing the window only minimizes it to the tray; choose "Quit DeepSeek Harness" from the tray menu).'
const OWNER_EXIT_POSIX_EN = 'Exit DSH cleanly via "App -> Quit" (closing the window may leave it in the tray or background; make sure DeepSeek Harness has fully exited).'

const OWNER_STALE_WIN_ZH = '若在任务管理器里确认已无 DeepSeek Harness 进程，说明上次异常退出遗留了陈旧的 profiles\\desktop\\lock 锁文件，可重新打开再正常退出一次 DSH 清除锁文件后重试。'
const OWNER_STALE_POSIX_ZH = '若在活动监视器/系统监视器（或 ps）里确认已无 DeepSeek Harness 进程，说明上次异常退出遗留了陈旧的 profiles/desktop/lock 锁文件，可重新打开再正常退出一次 DSH 清除锁文件后重试。'
const OWNER_STALE_WIN_EN = 'If Task Manager confirms no DeepSeek Harness process is running, a stale profiles\\desktop\\lock file was left behind by an unclean exit; reopen DSH and quit cleanly once to clear the lock file, then retry.'
const OWNER_STALE_POSIX_EN = 'If Activity Monitor/System Monitor (or ps) confirms no DeepSeek Harness process is running, a stale profiles/desktop/lock file was left behind by an unclean exit; reopen DSH and quit cleanly once to clear the lock file, then retry.'

function makeOwnerHelpZh(exitHint: string, homeLabel: string): string {
  return `本机授权维护（供 DSH 退出后由本机所有者执行，不会输出会话号或密钥）

用法：
  node owner-device.mjs status
    查看当前是否已记住本机以及是否有发送权限（若旧授权文件损坏或权限异常会一并提示）。
  node owner-device.mjs remember <主会话已完成的桥接任务号> --allow-send|--read-only
    按一笔本机主会话已完成的桥接任务登记记住本机授权（--allow-send 可发送，--read-only 只读；选项与位置参数顺序不限）。
    不要填 T3 自动新建工作会话里的任务号。
    执行前${exitHint}
  node owner-device.mjs forget
    清除当前记住本机的授权（也可清除损坏的旧授权文件）。
  node owner-device.mjs --help
    显示本帮助。

环境变量：
  DSH_HOME  DSH 用户数据目录（默认 ${homeLabel}），需与正在使用的 DSH 一致。`
}

function makeOwnerHelpEn(exitHint: string, homeLabel: string): string {
  return `Local device authorization maintenance (run by the local owner after DSH exits; never prints session IDs or keys)

Usage:
  node owner-device.mjs status [--lang en|zh]
    Check whether this device is currently remembered and whether send permission is granted (also flags corrupt or insecure legacy authorization files).
  node owner-device.mjs remember <completed primary-session bridge job ID> --allow-send|--read-only [--lang en|zh]
    Enroll a remembered-device grant from a completed bridge job in your primary session (--allow-send allows sending, --read-only is view-only; flags and positional arguments may appear in any order).
    Do not use a job ID from a worker session automatically created by T3.
    Before running: ${exitHint}
  node owner-device.mjs forget [--lang en|zh]
    Clear the current remembered-device authorization (also removes a corrupt legacy authorization file).
  node owner-device.mjs --help [--lang en|zh]
    Show this help.

Environment variables:
  DSH_HOME  DSH user data directory (default ${homeLabel}); must match the DSH instance you use.
  HB_LANG   CLI output language (en or zh; defaults to zh; overridden by --lang).`
}

const EXACT_EN: ReadonlyMap<string, string> = new Map<string, string>([
  // Help texts
  [DOCTOR_HELP_ZH, DOCTOR_HELP_EN],
  [makeOwnerHelpZh(OWNER_EXIT_WIN_ZH, '%USERPROFILE%\\.dsh'), makeOwnerHelpEn(OWNER_EXIT_WIN_EN, '%USERPROFILE%\\.dsh')],
  [makeOwnerHelpZh(OWNER_EXIT_POSIX_ZH, '~/.dsh'), makeOwnerHelpEn(OWNER_EXIT_POSIX_EN, '~/.dsh')],

  // Upgrade & official balance notes
  [UPGRADE_PLUGIN_ZH, UPGRADE_PLUGIN_EN],
  [UPGRADE_CONNECTOR_ZH, UPGRADE_CONNECTOR_EN],
  [OFFICIAL_BALANCE_ZH, OFFICIAL_BALANCE_EN],

  // owner-device.mjs errors & status hints
  [
    '参数不正确。请使用 status、forget 或 remember <已完成的桥接任务号> --allow-send|--read-only（顺序不限）；运行 --help 查看完整用法。',
    'Invalid arguments. Use status, forget, or remember <completed bridge job ID> --allow-send|--read-only (in any order); run --help for full usage.',
  ],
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
    'No matching completed primary-session bridge job was found. Use a bridge job ID with state "completed" from the DSH primary session, verify DSH_HOME points to the right directory, and retry.',
  ],
  [
    '这个任务号属于 T3 自动新建的工作会话，不能用来登记记住本机。请改用主会话（原本启用桥接的会话）里状态为「已完成」的桥接任务号后再重试。',
    'This job ID belongs to a worker session automatically created by T3 and cannot be used to enroll a remembered device. Use a completed bridge job ID from the primary session (where Bridge was enabled) and retry.',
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
  [
    '官方余额：已开启（订阅满额或不可用时任务会按量扣费）。',
    'Official balance: enabled (jobs incur pay-as-you-go charges when subscriptions are full or unavailable).',
  ],
  ['时间线有缺口，部分阶段没有记录。', 'Timeline has gaps; some phases were not recorded.'],
  ['已写入诊断文件。', 'Diagnostic file written.'],

  // doctor.mjs common advice, summaries & next steps
  ['从 DSH「桥接」面板复制完整连接名。', 'Copy the full connection name from the DSH "Bridge" panel.'],
  ['在 DSH 核对原任务的回执，不要重发。', 'Check the original job receipt in DSH; do not resubmit.'],
  ['稍后按原任务号查询。', 'Query again later using the original job ID.'],
  ['确认使用同一版本的完整 Bridge 工具包。', 'Confirm you are using the complete Bridge toolkit of the same version.'],
  ['连接名或参数组合不符。', 'Invalid connection name or option combination.'],
  ['运行 node doctor.mjs --help 查看用法。', 'Run node doctor.mjs --help to view usage.'],
  ['结果正文仅在交互式终端显示。', 'Result body can only be displayed in an interactive terminal.'],
  ['在终端直接运行 --result，不要重定向。', 'Run --result directly in a terminal without output redirection.'],
  ['命令参数无效。', 'Invalid command arguments.'],
  ['此版本不能查询任务时间线。', 'This version does not support querying job timelines.'],
  ['未能核实原任务的状态或时间线。', 'Could not verify the original job status or timeline.'],
  ['当前许可下没有可读取的结果正文。', 'No readable result body is available under the current permission.'],
  ['在 DSH 查看原任务结果。', 'View the original job result in DSH.'],
  ['无法完成 Bridge 诊断。', 'Could not complete Bridge diagnostics.'],
  ['未能写入诊断文件。', 'Could not write diagnostic file.'],
  ['指定可写目录中的新文件名。', 'Specify a new filename in a writable directory.'],
  ['在 DSH 核对所选线路的订阅状态。', 'Check the selected route subscription status in DSH.'],
  ['无需操作。', 'No action needed.'],

  // doctor.mjs hostAdvice
  ['DSH Desktop 的载入进程已退出。', 'The DSH Desktop host process has exited.'],
  ['打开 DSH Desktop。', 'Open DSH Desktop.'],
  ['Harness Bridge 已在 DSH 停用。', 'Harness Bridge is disabled in DSH.'],
  ['在 DSH 启用 Harness Bridge。', 'Enable Harness Bridge in DSH.'],
  ['旧版 Bridge 随 Smart Flash 停止。', 'Legacy Bridge stopped along with Smart Flash.'],
  ['在 DSH 启用 Smart Flash 与 Harness Bridge。', 'Enable Smart Flash and Harness Bridge in DSH.'],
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
  ['旧版 Smart Flash 已载入，尚未单独确认 Bridge。', 'Legacy Smart Flash is loaded, and Bridge has not been independently confirmed.'],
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
  ['已连接 · 主会话忙碌。', 'Connected · Primary session busy.'],
  ['已连接 · 会话忙碌。', 'Connected · Session busy.'],
  ['已连接 · 主会话已暂停。', 'Connected · Primary session paused.'],
  ['已连接 · 会话已暂停。', 'Connected · Session paused.'],
  [
    '已连接 · 主会话正忙或有消息排队，旧任务仍待核实。主会话暂停接单。',
    'Connected · Primary session is busy or has queued messages, and an older job still awaits review. Primary session is paused for new jobs.',
  ],
  [
    '已连接 · 主会话这一轮空闲，旧任务仍待核实。主会话暂停接单。',
    'Connected · Primary session is idle this turn, and an older job still awaits review. Primary session is paused for new jobs.',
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

  // desktop-session.mjs DesktopProbe BridgeIssue messages & next steps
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
  ['该宿主只支持查看最近任务。', 'This host only supports listing recent jobs.'],
  ['从最近记录查原请求编号，不要重发。', 'Look up the original request ID in recent jobs; do not resubmit.'],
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
  ['完成配对的不是指定连接。', 'Pairing completed for a different connection than requested.'],

  // health-report.ts NEXT strings
  [
    '已连接且可发单：用 bridge_submit 发单，结果按原任务编号用 bridge_status 或 bridge_wait 查询。',
    'Connected and ready to send: submit jobs with bridge_submit, and check results with bridge_status or bridge_wait using the original job ID.',
  ],
  [
    '会话忙：请等当前回合结束；已提交的任务按原任务号查状态，不要重发。',
    'Session is busy: wait for the current turn to finish; check submitted jobs by original job ID without resubmitting.',
  ],
  [
    '会话有待核实任务：请在 DSH 按原任务号核对并确认已停止，再解除会话暂停。不要重发。',
    'Session has a job awaiting review: verify it in DSH by original job ID and confirm it has stopped before resuming the session. Do not resubmit.',
  ],
  [
    '主会话正忙，请等当前回合结束。已有任务按原任务号查，不要换 requestId 重发。独立的新任务可用 sessionId:"new" 另开工作会话。',
    'Primary session is busy; wait for the current turn to finish. Check existing jobs by original job ID without changing requestId. Independent new jobs can start a new work session with sessionId:"new".',
  ],
  [
    '主会话有旧任务待核实。请用户在 DSH 主会话点「桥接」，按原任务号核对，本人确认已停再解除暂停。原号用 bridge_list 查，不要换 requestId 重发。独立的新任务可用 sessionId:"new" 另开工作会话。',
    'Primary session has an older job awaiting review. Open "Bridge" in the DSH primary session, check by original job ID, and confirm it has stopped before resuming. Use bridge_list to find the ID; do not resubmit with a new requestId. Independent new jobs can use sessionId:"new".',
  ],
  [
    '已连接，但会话当前不能接收新任务：请在 DSH 桥接面板查看原因；已有任务按原任务号查询。',
    'Connected, but the session cannot accept new jobs right now: check the reason in the DSH Bridge panel; query existing jobs by original job ID.',
  ],
  [
    '订阅额度用完了，现在发单会被拒：请用户等额度恢复，或在 DSH 换用其他订阅。已有任务按原任务号查询。',
    'Subscription quota is exhausted and new submissions will be rejected: wait for quota reset or switch subscriptions in DSH. Query existing jobs by original job ID.',
  ],
  [
    '还没接入订阅账号，现在发单会被拒：请用户到 DSH「设置 → 模型」添加。',
    'No subscription account is configured, so new submissions will be rejected: add one in DSH "Settings -> Models".',
  ],
  [
    '当前地区或网络不可用，现在发单会被拒：请用户检查网络或代理地区设置，或改用其他可用线路。已有任务按原任务号查询。',
    'Current region or network is unavailable, so new submissions will be rejected: check your network or proxy region settings, or switch to another available route. Query existing jobs by original job ID.',
  ],
  [
    '会话当前是完全权限，不能收任务：请用户在 DSH 改为「只能查看」或「工作区内修改」。已有任务按原任务号查询。',
    'Session is currently set to Full access and cannot accept jobs: switch it to "View only" or "Edit in workspace" in DSH. Query existing jobs by original job ID.',
  ],
  [
    '已授权的会话尚未打开：查旧任务直接用原任务号，发新任务时会按需打开会话。',
    'The authorized session is not open yet: query old jobs directly by original job ID; sending a new job will open the session on demand.',
  ],
  [
    '已连接且有发送许可，但 Smart Flash 当前不可用，发单会被拒绝：先在 DSH 启用 Smart Flash，再查 bridge_health。',
    'Connected with send permission, but Smart Flash is currently unavailable and submissions will be rejected: enable Smart Flash in DSH, then re-check bridge_health.',
  ],
  [
    '此连接只能查看：需要发单时先 bridge_disconnect，再由本人在 DSH 重新配对并勾选允许发送。',
    'This connection is read-only: to submit jobs, call bridge_disconnect first, then re-pair in DSH with send permission enabled.',
  ],
  [
    '此连接只能查看，Smart Flash 也不可用：如需发单，先在 DSH 启用 Smart Flash。',
    'This connection is read-only and Smart Flash is unavailable: enable Smart Flash in DSH first if you need to submit jobs.',
  ],
  [
    'Bridge 已在 DSH 载入：在要用的会话打开桥接面板启用连接，复制完整连接名后调用 bridge_pair。',
    'Bridge is loaded in DSH: open the Bridge panel in the target session, enable the connection, copy the full connection name, and call bridge_pair.',
  ],
  [
    'Bridge 已载入，Smart Flash 当前不可用：只读诊断仍可用；要启用手工连接，先在 DSH 启用 Smart Flash。',
    'Bridge is loaded, but Smart Flash is currently unavailable: read-only diagnostics still work; enable Smart Flash in DSH first to use manual connections.',
  ],
  [
    'DSH 已载入 Smart Flash：在会话的桥接面板启用连接，复制完整连接名后调用 bridge_pair（看不到桥接面板时先在 DSH 启用 Harness Bridge）。',
    'Smart Flash is loaded in DSH: enable the connection in the session Bridge panel, copy the full connection name, and call bridge_pair (enable Harness Bridge in DSH if the Bridge panel is not visible).',
  ],
  [
    '只确认了 Smart Flash：请在 DSH 确认已启用 Harness Bridge，再查 bridge_health。',
    'Only Smart Flash was confirmed: verify Harness Bridge is enabled in DSH, then check bridge_health again.',
  ],
  [
    '配对等待本人确认：请用户在 DSH 桥接面板输入这六位码，要让 T3 发任务就同时勾选「允许 T3 发送和取消任务」，再确认；等用户回复后再调用一次 bridge_connection 查看结果，不要循环查询。',
    'Pairing awaits owner confirmation: enter the 6-digit code in the DSH Bridge panel, check "Allow T3 to send and cancel jobs" if needed, and confirm; after the user replies, call bridge_connection once without polling.',
  ],
  [
    '配对未获确认（被拒绝或超时）：如仍需连接，重新 bridge_pair，并请本人在 DSH 及时核对确认。',
    'Pairing was not confirmed (rejected or timed out): call bridge_pair again if still needed and confirm promptly in DSH.',
  ],
  [
    '这个连接名当前没有会话在监听：在 DSH 会话的桥接面板重新启用连接，复制新的完整连接名后再 bridge_pair。',
    'No session is listening on this connection name: re-enable the connection in the DSH Bridge panel, copy the new full connection name, and call bridge_pair.',
  ],
  [
    'DSH 端的连接位已满，或另一个配对正在等本人确认：请用户在 DSH 的桥接面板处理掉那个配对请求，或断开不再使用的 T3 连接，再重新 bridge_pair。',
    'DSH connection slots are full or another pairing awaits confirmation: resolve the pending pairing or disconnect unused T3 links in the DSH Bridge panel, then call bridge_pair again.',
  ],
  [
    '握手失败：确认 T3 连接器与 DSH 中的 Bridge 为同一版本后，重新 bridge_pair。',
    'Handshake failed: confirm the T3 connector and DSH Bridge plugin are the same version, then call bridge_pair again.',
  ],
  [
    '对方未通过 DSH 实时 Bridge 校验：只使用日用 DSH 桥接面板显示的完整连接名重新 bridge_pair。',
    'Peer failed live DSH Bridge verification: call bridge_pair again using only the full connection name shown in daily DSH\'s Bridge panel.',
  ],
  [
    '配对过程中连接被关闭：确认该会话仍打开且已启用桥接，再重新 bridge_pair。',
    'Connection closed during pairing: confirm the session is still open with Bridge enabled, then call bridge_pair again.',
  ],
  [
    '连接名无效：从 DSH 桥接面板复制完整连接名后重新 bridge_pair。',
    'Invalid connection name: copy the full connection name from the DSH Bridge panel and call bridge_pair again.',
  ],
  [
    '上次配对未完成：从 DSH 桥接面板复制完整连接名后重新 bridge_pair。',
    'The previous pairing did not complete: copy the full connection name from the DSH Bridge panel and call bridge_pair again.',
  ],
  [
    '本机与 DSH 记录的设备密钥不一致，旧授权不能沿用：请本人在 DSH 核对后重新 bridge_pair。',
    'Local and DSH device keys do not match so the old grant cannot be reused: verify in DSH and call bridge_pair again.',
  ],
  [
    '本端已断开连接：需要继续时用桥接面板上的完整连接名重新 bridge_pair，并由本人在 DSH 确认。',
    'Disconnected from this side: to continue, call bridge_pair with the full connection name from the Bridge panel and confirm in DSH.',
  ],
  [
    '连接已断开：请本人在 DSH 重新配对；之后先按原任务编号查询，不要换 requestId 重发。',
    'Connection lost: re-pair in DSH, then query by the original job ID first without resubmitting with a new requestId.',
  ],
  [
    '连不上 DSH，多半是没打开或还在启动。请用户打开 DSH Desktop，已记住的授权会自动接上，不用重新配对。DSH 已经开着的话，请在原会话的「桥接」里确认桥接没有停用。已有任务按原编号查询，不要重发。',
    'Cannot reach DSH — it is likely closed or still starting. Open DSH Desktop and your remembered authorization will reconnect automatically without re-pairing. If DSH is already open, confirm Bridge is still enabled in the original session. Query existing jobs by original ID; do not resubmit.',
  ],
  [
    '本机授权没有了（撤销过、停用过桥接，或还没记住过）：请用户在 DSH 原会话点「桥接」→「管理连接」→「记住这台电脑」，之后会自动接上。没有这个按钮就先按 bridge_pair 的说明配对一次。先按原任务编号查询，不要重发。',
    'No local device authorization is active (revoked, Bridge disabled, or not yet remembered): in the DSH primary session, click "Bridge" -> "Manage connections" -> "Remember this computer" to reconnect automatically. If that button is unavailable, pair once using bridge_pair. Query existing jobs by original ID first; do not resubmit.',
  ],
  [
    '本机授权只能查看：需要发单时，请用户在原会话点「桥接」→「管理连接」→「改权限」，选「可发单」。',
    'Local device authorization is read-only: to allow sending, open "Bridge" -> "Manage connections" -> "Change permission" in the primary session and choose "Allow send".',
  ],
  [
    '这个对话主动断开过，本机授权还在：重开 T3 对话就会自动连上，不用重新配对。',
    'This conversation disconnected explicitly while local device authorization remains intact: reopen the T3 conversation to reconnect automatically without re-pairing.',
  ],
  [
    'DSH 端的连接位已满，这个 T3 对话连不上。请用户关掉几个不用的 T3 对话后再试，不用重新配对。',
    'DSH connection slots are full, so this T3 conversation cannot connect. Close a few unused T3 conversations and try again without re-pairing.',
  ],
  [
    '已记住的连接未通过健康检查：在 DSH 核对本机授权及两端版本后再查 bridge_health。',
    'The remembered connection failed the health check: verify local device authorization and matching versions on both sides in DSH, then re-check bridge_health.',
  ],
  [
    '授权已被本人在 DSH 撤回：如需继续，请本人重新配对；之后先按原任务编号查询，不要换 requestId 重发。',
    'Authorization was revoked by the owner in DSH: re-pair if needed, then query by original job ID without resubmitting with a new requestId.',
  ],
  [
    '授权已到期：请本人在 DSH 重新配对；之后先按原任务编号查询，不要换 requestId 重发。',
    'Authorization has expired: re-pair in DSH, then query by original job ID without resubmitting with a new requestId.',
  ],
  [
    '授权已失效（被撤回或已到期）：请本人在 DSH 重新配对；之后先按原任务编号查询，不要换 requestId 重发。',
    'Authorization is no longer valid (revoked or expired): re-pair in DSH, then query by original job ID without resubmitting with a new requestId.',
  ],
  [
    'DSH 端已关闭这条连接（会话停用了桥接或已关闭）：在会话的桥接面板重新启用连接，用新的完整连接名重新 bridge_pair。',
    'DSH closed this connection (Bridge disabled or session closed): re-enable the connection in the session Bridge panel and call bridge_pair with the new full connection name.',
  ],
  [
    'DSH Desktop 没在运行：请用户打开它，再查 bridge_health。记住过本机的会自动接上，不用重新配对。',
    'DSH Desktop is not running: open it, then check bridge_health again. Remembered devices will reconnect automatically without re-pairing.',
  ],
  [
    'Harness Bridge 已在 DSH 停用：在 DSH 重新启用 Harness Bridge 后再查 bridge_health。',
    'Harness Bridge is disabled in DSH: re-enable Harness Bridge in DSH, then check bridge_health again.',
  ],
  [
    'Smart Flash 已在 DSH 停用，旧版 Bridge 随之停止：在 DSH 启用 Smart Flash 与 Harness Bridge 后再查 bridge_health。',
    'Smart Flash is disabled in DSH and legacy Bridge stopped with it: enable Smart Flash and Harness Bridge in DSH, then check bridge_health again.',
  ],
  [
    '连接名对应的 DSH 会话不可达：打开 DSH Desktop 并在会话的桥接面板启用连接后，用新的完整连接名重新 bridge_pair。',
    'The DSH session for this connection name is unreachable: open DSH Desktop, enable the connection in the session Bridge panel, and call bridge_pair with the new full connection name.',
  ],
  [
    '所连对象不是日用 DSH 的实时 Bridge：先 bridge_disconnect，再用日用 DSH 桥接面板的完整连接名重新配对。',
    'Connected peer is not daily DSH\'s live Bridge: call bridge_disconnect first, then re-pair with the full connection name from daily DSH\'s Bridge panel.',
  ],
  [
    'DSH 报告 Bridge 暂未就绪：稍后再查 bridge_health，期间不要发单。',
    'DSH reports Bridge is not ready yet: check bridge_health again shortly and do not submit jobs in the meantime.',
  ],
  [
    '当前 DSH_HOME 下没有 Bridge 载入记录：打开 DSH Desktop 并启用 Harness Bridge 后再查 bridge_health。',
    'No Bridge activation record found under the current DSH_HOME: open DSH Desktop, enable Harness Bridge, and check bridge_health again.',
  ],
  [
    '无法确认 Bridge 是否已在 DSH 载入：在 DSH Desktop 确认 Harness Bridge 已启用后再查 bridge_health。',
    'Could not confirm whether Bridge is loaded in DSH: verify Harness Bridge is enabled in DSH Desktop, then check bridge_health again.',
  ],
  [
    '任务记录暂时被占用：稍后按原任务号查询，不要重发任务。',
    'Job journal is temporarily busy: query again later using the original job ID; do not resubmit.',
  ],
  [
    'DSH 未按时回复健康查询：稍后再查 bridge_health；在途任务按原编号查询，不要重发。',
    'DSH did not reply to the health probe in time: check bridge_health again later; query in-flight jobs by original ID without resubmitting.',
  ],
  [
    '本连接的请求位已满（多为长等待占用）：先结束多余的 bridge_wait 或等进行中的请求返回，再查 bridge_health；不要重发任务。',
    'Request slots on this connection are full (usually due to active waits): end extra bridge_wait calls or wait for in-flight requests to finish, then re-check bridge_health without resubmitting.',
  ],
  [
    '健康查询没有得到有效回复：先 bridge_disconnect，再请本人在 DSH 重新配对；之后按原任务编号查询。',
    'Health probe did not receive a valid reply: call bridge_disconnect first, re-pair in DSH, and then query by original job ID.',
  ],

  // diagnostics.ts COMMAND_ROWS / METER_ROWS / TEXT strings (for doctor --status failed jobs)
  [
    '尚未配对。请从 DSH「桥接」面板复制完整连接名发起配对，由本人在 DSH 确认。',
    'Not paired yet. Copy the full connection name from the DSH "Bridge" panel to pair and confirm in DSH.',
  ],
  [
    '连接未配对或已更换。请从 DSH「桥接」面板复制完整连接名，重新发起配对。',
    'Connection is unpaired or has changed. Copy the full connection name from the DSH "Bridge" panel and pair again.',
  ],
  [
    '配对已过期。请本人重新配对；连上后先按原任务号查询，不要重发。',
    'Pairing has expired. Re-pair in DSH, then query by the original job ID without resubmitting.',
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
    'Pairing did not complete. Start pairing again and confirm in DSH.',
  ],
  [
    '连接已丢失。请重新配对；连上后先按原任务号查询，不要重发。',
    'Connection lost. Re-pair and query by the original job ID first; do not resubmit.',
  ],
  [
    '连不上 DSH，本机授权仍在。请打开 DSH Desktop 会自动接上，不用重新配对；已有任务按原号查询，不要重发。',
    'Cannot reach DSH while local authorization remains intact. Open DSH Desktop to reconnect automatically without re-pairing; query existing jobs by original ID without resubmitting.',
  ],
  [
    '等待超时，任务状态尚未确认。请按原任务号继续用 bridge_wait 查询，不要重发任务。',
    'Wait timed out before job status was confirmed. Continue checking with bridge_wait using the original job ID; do not resubmit.',
  ],
  [
    '无法确认对端是本机 DSH，连接已放弃。请从 DSH「桥接」面板重新复制连接名再配对。',
    'Could not confirm the peer is local DSH; connection aborted. Copy the connection name again from the DSH "Bridge" panel and re-pair.',
  ],
  [
    '对端模式不符（模拟版与真实订阅版混用）。请确认安装的是正确版本的 Bridge。',
    'Peer mode mismatch (simulation mixed with live subscription). Verify the right Bridge build is installed.',
  ],
  [
    '本地连接已断开。请重新配对；连上后先按原任务号查询，不要重发。',
    'Local connection closed. Re-pair and query by original job ID first; do not resubmit.',
  ],
  [
    '授权已被撤回。请本人重新配对；连上后先按原任务号查询，不要重发。',
    'Authorization was revoked. Re-pair in DSH and query by original job ID first; do not resubmit.',
  ],
  [
    '本人拒绝或没有及时确认配对。需要时请重新发起配对。',
    'Pairing was rejected or not confirmed in time. Start pairing again if needed.',
  ],
  [
    '配对已取消。需要时请重新发起配对。',
    'Pairing was cancelled. Start pairing again if needed.',
  ],
  [
    '连接名格式不对。请从 DSH「桥接」面板复制完整连接名。',
    'Invalid connection name format. Copy the full connection name from the DSH "Bridge" panel.',
  ],
  [
    '找不到可连接的 DSH 桥接。请确认 DSH 已打开，且该会话已启用桥接。',
    'No reachable DSH Bridge found. Confirm DSH is open and Bridge is enabled for the session.',
  ],
  [
    '连接名已被其他进程占用。请在 DSH「桥接」面板重新启用桥接。',
    'Connection name is already in use by another process. Re-enable Bridge in the DSH "Bridge" panel.',
  ],
  [
    '连接握手或协议校验失败。请确认两端是同一版本的 Bridge，再重新配对。',
    'Connection handshake or protocol verification failed. Confirm both sides run the same Bridge version, then re-pair.',
  ],
  [
    '连接没有按时回复，这次请求的结果不明。请按原任务号查询状态，不要换请求号重发。',
    'Connection did not reply in time and the request outcome is uncertain. Query status by original job ID without resubmitting under a new request ID.',
  ],
  [
    '本连接的请求位已满。请等进行中的等待结束后再查询，不要为此换号重发。',
    'Request slots on this connection are full. Wait for active waits to finish before querying again; do not resubmit with a new ID.',
  ],
  [
    '任务记录正忙，本次操作未登记。请先按原号核对，不要换号重发。',
    'Job journal is busy and this operation was not recorded. Check by original ID first without resubmitting under a new ID.',
  ],
  [
    '任务记录写不进去，这个任务没有发出。请检查磁盘空间和权限，再作为新任务提交。',
    'Could not write to the job journal, so this job was not sent. Check disk space and permissions, then submit as a new job.',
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
    'This connection can only view status. To send jobs, re-pair in DSH with send permission enabled.',
  ],
  [
    '发送许可在执行前失效，任务按结果不明处理。请先在 DSH 核对并确认停止，不要重发。',
    'Send permission expired before execution, so the job is treated as uncertain. Verify and confirm it stopped in DSH; do not resubmit.',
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
    'This request ID was already used in another local session, so nothing was submitted. Check the original session without resubmitting; use a new ID for a new task.',
  ],
  [
    '同一任务的等待过多。请结束多余的等待，改为按原任务号查询。',
    'Too many concurrent waits on the same job. End extra waits and query by original job ID instead.',
  ],
  [
    '这条连接已有多个长等待。请按原任务号查询状态或事件，不要重发。',
    'This connection already has multiple active waits. Query status or events by original job ID without resubmitting.',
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
    'This item\'s result could not be confirmed while other items are unaffected. Query by original job ID without resubmitting under a new ID.',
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
    '该会话尚未启用桥接。请在 DSH「桥接」面板启用。',
    'Bridge is not enabled for this session yet. Enable it in the DSH "Bridge" panel.',
  ],
  [
    '桥接正在关闭。请稍后在 DSH 刷新状态。',
    'Bridge is closing. Refresh status in DSH shortly.',
  ],
  [
    '桥接正在关闭。请稍后在 DSH 刷新状态；结果不明时不要重发。',
    'Bridge is closing. Refresh status in DSH shortly; do not resubmit if the outcome is uncertain.',
  ],
  [
    'Bridge 已停止，本次没有提交。请重新启动 Bridge 后先按原任务号查询。',
    'Bridge is stopped and nothing was submitted. Restart Bridge and query by original job ID first.',
  ],
  [
    'Smart Flash 订阅服务不可用。请在 DSH 确认 Smart Flash 插件已启用。',
    'Smart Flash subscription service is unavailable. Confirm the Smart Flash plugin is enabled in DSH.',
  ],
  [
    'Smart Flash 已重载。请在 DSH 按原任务号核对已执行的部分，不要重发。',
    'Smart Flash reloaded. Check what already ran in DSH using the original job ID; do not resubmit.',
  ],
  [
    '桥接在执行期间卸载，结果待核实。请重新启用后在 DSH 按原任务号核对结果，不要重发。',
    'Bridge unloaded during execution and the outcome requires review. Re-enable Bridge and check by original job ID in DSH; do not resubmit.',
  ],
  [
    '会话处于完全权限；前面的步骤可能已经执行，请先到 DSH 切回「只能查看」或「工作区内修改」，不要直接重提。',
    'Session is set to Full access; earlier steps may have already run. Switch back to "View only" or "Edit in workspace" in DSH before deciding next steps; do not resubmit directly.',
  ],
  [
    '无法确认会话权限；前面的步骤可能已经执行，请先到 DSH 核对「只能查看」或「工作区内修改」，不要直接重提。',
    'Session permission could not be verified; earlier steps may have already run. Confirm "View only" or "Edit in workspace" in DSH; do not resubmit directly.',
  ],
  [
    '当前模型不支持指定推理强度；前面的步骤可能已经执行，请先到 DSH 核对，不要直接重提。',
    'The current model does not support the requested reasoning effort; earlier steps may have already run. Check in DSH first and do not resubmit directly.',
  ],
  [
    '执行期间线路改变。请在 DSH 按原任务号核对已执行的部分，不要重发。',
    'The route changed during execution. Check what already ran in DSH by original job ID; do not resubmit.',
  ],
  [
    '会话已关闭或删除。请到 DSH 核对结果，不要直接重提。',
    'The session was closed or deleted. Check the outcome in DSH; do not resubmit directly.',
  ],
  [
    '该线路不属于已授权订阅；前面的步骤可能已经执行，请先到 DSH 核对，不要直接重提。',
    'That route is not an authorized subscription; earlier steps may have already run. Check in DSH first and do not resubmit directly.',
  ],
  [
    '宿主未进入本回合。请在 DSH 确认原会话状态。',
    'The host did not enter this turn. Check the original session status in DSH.',
  ],
  [
    '订阅额度已用尽；前面的步骤可能已经执行，请先到 DSH 核对，不要直接重提。',
    'Subscription quota is exhausted; earlier steps may have already run. Check in DSH first and do not resubmit directly.',
  ],
  [
    '用户中途调低了会话权限，这笔任务和它派出的子代理已停下，结果待核实。请在 DSH 按原任务号核对已执行的部分，不要重发。',
    'The owner lowered session permissions mid-run, stopping this job and its subagents; outcome requires review. Check in DSH by original job ID and do not resubmit.',
  ],
  [
    '当前线路不能用于这笔任务。请先在 DSH 核对已执行的部分，不要直接重提。只用订阅时，请保持 Smart Flash 的官方余额关闭。',
    'The current route cannot serve this job. Check what already ran in DSH without resubmitting directly. To stay subscription-only, keep Smart Flash\'s official balance off.',
  ],
  [
    '还没接入订阅账号，任务没有发出。请用户先到 DSH「设置 → 模型」添加订阅账号。',
    'No subscription account is configured, so the job was not sent. Add a subscription account in DSH "Settings -> Models".',
  ],
  [
    '没有可用的订阅线路；前面的步骤可能已经执行，请先到 DSH 核对，不要直接重提。',
    'No subscription route is available; earlier steps may have already run. Check in DSH first and do not resubmit directly.',
  ],
  [
    '已执行，用户在中途加了话，后面的回答不转给 T3，请到 DSH 对话里看，不要自动重发。工作会话从此归用户，新任务用 sessionId:"new" 另开。',
    'Executed, but the owner joined the conversation mid-run so subsequent replies are not forwarded to T3. View the reply in DSH and do not auto-resubmit; start new jobs with sessionId:"new".',
  ],
  [
    '已执行，但没有给出正文。请先到 DSH 对话里核对回答，不要直接重提。',
    'Executed, but no answer text was returned. Check the conversation in DSH first and do not resubmit directly.',
  ],
  [
    'DSH 未能创建工作会话，任务没有发出。不要往主会话补发需要上文的活；另开工作会话、把上文写进正文，换新请求号再交。',
    'DSH could not create a work session, so the job was not sent. Do not send context-dependent work to the primary session; open a new work session with the context included and a new request ID.',
  ],
  [
    '现在不能另开会话，任务没有发出。互不相干的任务可以去掉 sessionId 发到主会话；要接着旧会话问的，请用户在面板打开「T3 可以同时派多笔」。',
    'Opening another session is currently disabled, so the job was not sent. Independent jobs may omit sessionId to run in the primary session; to continue old sessions, enable "Allow parallel T3 jobs" in the panel.',
  ],
  [
    '用户没有打开（或刚关掉）「T3 可以自己选文件夹」，这笔没有继续。请用户在桥接面板的「连接与授权」里打开。不要自己去掉 cwd：那样会在主会话的文件夹里动手。',
    'Custom folder selection ("Allow T3 to choose folders") is disabled, so this job did not proceed. Enable it under "Connection & authorization" in the Bridge panel; do not drop cwd silently.',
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
    'This conversation disconnected explicitly. Reopen the T3 conversation, then check by original job ID without resubmitting.',
  ],
  [
    '目标会话未在运行。请在 DSH 打开该会话后再试。',
    'The target session is not running. Open the session in DSH and try again.',
  ],
  [
    '桥接仅支持普通根会话（子代理会话不可用）。请切换回根会话后再试。',
    'Bridge only supports ordinary root sessions (subagent sessions are unsupported). Switch back to a root session and try again.',
  ],
  [
    '当前会话类型不支持桥接。请切换回普通根会话后再试。',
    'This session type does not support Bridge. Switch back to an ordinary root session and try again.',
  ],
  [
    '当前模型不在桥接许可范围内。请在 DSH 模型菜单选择允许的模型后再试。',
    'The current model is not permitted for Bridge. Choose an allowed model from the DSH model menu and try again.',
  ],
  [
    '未能核实当前模型线路。请在 DSH 确认对应插件已加载后再试。',
    'Could not verify the current model route. Confirm the required plugin is loaded in DSH and try again.',
  ],
  [
    '宿主缺少桥接所需的安全接口。请检查 DSH 版本与插件状态。',
    'The host is missing security APIs required by Bridge. Check the DSH version and plugin status.',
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
    '未能确认撤回排队消息，结果待核实。请先在 DSH 当前会话核对，不要重发。',
    'Could not confirm withdrawal of the queued message; outcome requires review. Check the current DSH session first and do not resubmit.',
  ],
  [
    '该线路的密钥无效或已失效（HTTP 401），已暂停。请到 DSH 设置检查密钥并点 ↻ 刷新后再发起。',
    'The API key for this route is invalid or expired (HTTP 401) and the route is paused. Check the key in DSH Settings and click ↻ Refresh.',
  ],
  [
    '该线路需要付款或余额不足（HTTP 402），已暂停。请在服务商充值或在 DSH 切换其他可用订阅线路。',
    'This route requires payment or has insufficient balance (HTTP 402) and is paused. Top up with the provider or switch to another subscription route in DSH.',
  ],
  [
    '该线路账户没有权限（HTTP 403），已暂停。请在 DSH 检查账户权限或切换其他可用订阅线路。',
    'The account for this route lacks permission (HTTP 403) and is paused. Check account permissions or switch routes in DSH.',
  ],
  [
    '当前地区或网络不可用，已暂停该线路。请检查网络或代理地区设置，或在 DSH 切换其他可用订阅线路。',
    'Current region or network is unavailable and this route is paused. Check your network or proxy region settings, or switch to another available subscription route in DSH.',
  ],
  [
    '该线路未找到对应模型（HTTP 404），已暂停。请到 DSH「设置 → 模型」核对模型名并点 ↻ 刷新恢复。',
    'Model not found on this route (HTTP 404) and the route is paused. Check the model name in DSH "Settings -> Models" and click ↻ Refresh.',
  ],
  [
    '上游线路触发限流（HTTP 429），已进入冷却。请等冷却结束并先在 DSH 核对已有步骤，再决定是否重新发起。',
    'Upstream route hit a rate limit (HTTP 429) and is cooling down. Wait for cooldown and check completed steps in DSH before deciding whether to start a new job.',
  ],
  [
    '上游线路触发限流，已进入冷却。请等冷却结束并先在 DSH 核对已有步骤，再决定是否重新发起。',
    'Upstream route hit a rate limit and is cooling down. Wait for cooldown and check completed steps in DSH before deciding whether to start a new job.',
  ],
  [
    '上游订阅额度已用尽。请等额度重置或在 DSH 切换其他订阅线路；先核对已有步骤，不要重发。',
    'Upstream subscription quota is exhausted. Wait for quota reset or switch subscription routes in DSH; check existing steps first and do not resubmit.',
  ],
  [
    '上游响应超时（HTTP 408），结果未知。请先在 DSH 核对是否已有输出，不要重发。',
    'Upstream response timed out (HTTP 408) and the outcome is unknown. Check DSH for any output first; do not resubmit.',
  ],
  [
    '上游网关超时（HTTP 504），结果未知。请先在 DSH 核对是否已有输出，不要重发。',
    'Upstream gateway timed out (HTTP 504) and the outcome is unknown. Check DSH for any output first; do not resubmit.',
  ],
  [
    '上游响应超时，结果未知。请先在 DSH 核对是否已有输出，不要重发。',
    'Upstream response timed out and the outcome is unknown. Check DSH for any output first; do not resubmit.',
  ],
  [
    '上游服务内部异常（HTTP 500）。请先在 DSH 核对已有步骤，不要自动重发。',
    'Upstream internal server error (HTTP 500). Check existing steps in DSH first; do not auto-resubmit.',
  ],
  [
    '上游网关异常（HTTP 502）。请先在 DSH 核对已有步骤，不要自动重发。',
    'Upstream bad gateway error (HTTP 502). Check existing steps in DSH first; do not auto-resubmit.',
  ],
  [
    '上游服务暂时不可用（HTTP 503）。请先在 DSH 核对已有步骤，不要自动重发。',
    'Upstream service temporarily unavailable (HTTP 503). Check existing steps in DSH first; do not auto-resubmit.',
  ],
  [
    '上游服务暂时不可用。请先在 DSH 核对已有步骤，不要自动重发。',
    'Upstream service is temporarily unavailable. Check existing steps in DSH first; do not auto-resubmit.',
  ],
  [
    '输入超过模型上下文长度上限。请精简任务文本或新开会话后再提交。',
    'Input exceeded the model context window limit. Shorten the task text or start a new session before submitting.',
  ],
  [
    '上游连接在确认结束前断开，结果未知。请先在 DSH 核对是否已有输出，不要重发。',
    'Upstream connection closed before completion was confirmed and the outcome is unknown. Check DSH for any output first; do not resubmit.',
  ],
  [
    '执行进程已断开，本任务没有发出。请重启 Bridge 后再提交。',
    'The worker process disconnected, so this job was not sent. Restart Bridge and submit again.',
  ],
  [
    '执行进程握手失败，本任务没有发出。请检查本地运行环境后重启 Bridge。',
    'Worker process handshake failed, so this job was not sent. Check your local runtime environment and restart Bridge.',
  ],
  [
    'Bridge 启动失败。请导出本报告，检查安装与运行环境。',
    'Bridge failed to start. Export this report and check your installation and runtime environment.',
  ],
  [
    '线路信息暂时读不到。请先按原任务号查看任务本身，稍后再查线路，不要因此重发任务。',
    'Route information is temporarily unavailable. Check the job itself by original job ID and query routes again later without resubmitting.',
  ],
  [
    '线路请求被拒绝。请确认会话空闲、线路选择有效。',
    'Route request was refused. Confirm the session is idle and the route selection is valid.',
  ],
  [
    '订阅视图无效，读不到线路。请在 DSH 查看 Smart Flash 状态。',
    'Subscription view is invalid so routes could not be read. Check Smart Flash status in DSH.',
  ],
  [
    '本回合在执行中失败，已发出的内容不会重放。请在 DSH 查看失败原因，再人工决定是否重新发起。',
    'This turn failed during execution and already-sent input will not be replayed. Check the failure reason in DSH before manually deciding whether to start a new job.',
  ],
  [
    '执行端拒绝了本次请求（没有发出，或在发出前被拦下）。请在 DSH 核对该会话的模型与线路设置。',
    'The runner refused this request (not sent or blocked prior to sending). Check the session\'s model and route settings in DSH.',
  ],
  [
    '执行端出错。请在 DSH 查看会话状态；结果不明时不要重发。',
    'Runner error occurred. Check session status in DSH; do not resubmit if the outcome is uncertain.',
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
    '该会话上一个任务的结果不明。请先在 DSH 核实并确认停止，不要重发。',
    'The previous job in this session has an uncertain outcome. Review and confirm it stopped in DSH first; do not resubmit.',
  ],
  [
    '任务结束，但没有可公开的结果。请在 DSH 会话中核对回答，不要重发。',
    'Job finished without a publishable result. Check the reply inside the DSH session; do not resubmit.',
  ],
  [
    '执行端没有给出确认的回答，结果不明。请在 DSH 核对，不要重发。',
    'The runner did not return a confirmed answer and the outcome is uncertain. Check in DSH; do not resubmit.',
  ],
  [
    '取消没有得到执行端确认，任务可能仍在运行。请在 DSH 核对并确认停止，不要重发。',
    'Cancellation was not confirmed by the runner, so the job may still be running. Verify and confirm it stopped in DSH; do not resubmit.',
  ],
  [
    '任务超时，停止也没有得到确认。请在 DSH 核对实际状态，不要重发。',
    'Job timed out and stopping was not confirmed. Check actual status in DSH; do not resubmit.',
  ],
  [
    'Bridge 重启前任务仍在进行，结果不明。请在 DSH 核对，不要重发。',
    'The job was still running before Bridge restarted and its outcome is uncertain. Check in DSH; do not resubmit.',
  ],
  [
    'Bridge 关闭时任务仍在执行，结果不明。请在 DSH 核对，不要重发。',
    'The job was still running when Bridge closed and its outcome is uncertain. Check in DSH; do not resubmit.',
  ],
  [
    '连接断开时任务仍在执行，结果不明。请在 DSH 核对，不要重发。',
    'The job was still running when the connection dropped and its outcome is uncertain. Check in DSH; do not resubmit.',
  ],
  [
    '授权撤回时任务仍在执行，结果不明。请在 DSH 核对，不要重发。',
    'The job was still running when authorization was revoked and its outcome is uncertain. Check in DSH; do not resubmit.',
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
    '任务超时，已确认停止。如仍需要，请先在 DSH 查看已执行的部分，再人工决定是否重新发起。',
    'Job timed out and stopping was confirmed. Check what already ran in DSH before manually deciding whether to start a new job.',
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
    '该线路订阅额度已用完。请等额度恢复，或改用其他可用线路。',
    'Subscription quota for this route is exhausted. Wait for quota reset or switch to another available route.',
  ],
  // diagnostics.ts METER_ROWS strings
  [
    '该线路密钥无效或已失效，已暂停。请到 DSH「设置 → 模型」检查密钥并点 ↻ 刷新。',
    'API key for this route is invalid or expired and the route is paused. Check the key in DSH "Settings -> Models" and click ↻ Refresh.',
  ],
  [
    '该线路需要付款或余额不足，已暂停。请在服务商充值或改用其他可用线路。',
    'This route requires payment or has insufficient balance and is paused. Top up with the provider or switch to another available route.',
  ],
  [
    '该线路账户没有权限，已暂停。请在 DSH 检查账户权限或改用其他可用线路。',
    'Account lacks permission for this route and it is paused. Check account permissions in DSH or switch to another available route.',
  ],
  [
    '该线路当前地区不可用，已暂停。请检查网络或代理地区设置，或改用其他可用线路。',
    'This route is unavailable in the current region and is paused. Check network or proxy region settings, or switch to another available route.',
  ],
  [
    '该线路未找到对应模型，已暂停。请到 DSH「设置 → 模型」核对模型名并点 ↻ 刷新恢复。',
    'Model not found on this route and it is paused. Check the model name in DSH "Settings -> Models" and click ↻ Refresh.',
  ],
  [
    '该线路上游暂时故障。请稍后再查，或改用其他可用线路。',
    'Upstream fault on this route. Check again later or switch to another available route.',
  ],
  [
    '该线路已到保护线，暂不继续派单。请等额度窗口恢复，或改用其他可用线路。',
    'This route has reached its protection threshold and is paused for new jobs. Wait for the quota window to recover or switch routes.',
  ],
  [
    '该线路订阅额度已用完。请等额度窗口恢复，或改用其他可用线路。',
    'Subscription quota for this route is exhausted. Wait for the quota window to recover or switch to another available route.',
  ],
  [
    '该线路尚未配置供应商或凭据。请在 DSH 的 Smart Flash 设置中核对。',
    'Provider or credentials are not configured for this route. Check Smart Flash settings in DSH.',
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
    '该线路的内含额度不足。请等额度窗口恢复，或改选其他线路。',
    'Insufficient included allowance on this route. Wait for the quota window to recover or pick another route.',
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
    '这条付费线路未启用。请选用订阅线路。Smart Flash 的官方余额开关打开后，T3 任务也可能扣费。',
    'This paid route is not enabled. Use a subscription route. Note that enabling Smart Flash\'s official balance may also charge T3 jobs.',
  ],
  [
    '该线路余额不足，已暂停。请在服务商充值或改用其他可用线路。',
    'Insufficient balance on this route and it is paused. Top up with the provider or switch to another available route.',
  ],
  [
    '该线路需要付款或余额不足（402），已暂停。请在服务商充值或改用其他可用线路。',
    'This route requires payment or has insufficient balance (402) and is paused. Top up with the provider or switch to another available route.',
  ],
  [
    '该线路未找到对应模型（404），已暂停。请到 DSH「设置 → 模型」核对模型名，改好后点 ↻ 刷新恢复。',
    'Model not found on this route (404) and it is paused. Fix the model name in DSH "Settings -> Models" and click ↻ Refresh.',
  ],
  // diagnostics.ts TEXT strings
  [
    '配对正等待本人确认。请本人在 DSH「桥接」面板输入客户端显示的配对码。',
    'Pairing awaits owner confirmation. Enter the pairing code shown by the client in the DSH "Bridge" panel.',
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
    'Could not confirm whether the connection is usable (check timed out or failed). Check connection status again later without resubmitting.',
  ],
  [
    'Smart Flash 执行能力未载入，不能执行任务。请在 DSH 中启用 Smart Flash 插件。',
    'Smart Flash execution capability is not loaded, so jobs cannot run. Enable the Smart Flash plugin in DSH.',
  ],
  [
    '独立执行进程已断开。请重启 Bridge，然后先按原任务号查询，不要重发。',
    'Independent worker process disconnected. Restart Bridge, then query by original job ID without resubmitting.',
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
    'Job was dispatched and has not produced its first output yet. Query later by original job ID without resubmitting.',
  ],
  [
    '任务正在执行。请稍后按原任务号查询，不要重复提交。',
    'Job is running. Query later by original job ID without resubmitting.',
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
  ['任务已完成。', 'Job completed.'],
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
])

function plural(count: string, singular: string, pluralWord: string): string {
  return count === '1' ? `${count} ${singular}` : `${count} ${pluralWord}`
}

function translateSingle(text: string): string {
  const exact = EXACT_EN.get(text)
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

  // Dynamic review advice from health-report.ts & doctor.mjs
  m = /^主会话正忙，请等当前回合结束；另有 (\d+) 个工作会话待核实，接着问旧会话前先请用户核实，不要换 requestId 重发。新任务可用 sessionId:"new" 另开。$/.exec(text)
  if (m) {
    return `Primary session is busy; wait for the current turn to finish. ${plural(m[1]!, 'work session awaits', 'work sessions await')} review — review in DSH before following up on old sessions, and do not resubmit with a new requestId. New jobs can use sessionId:"new".`
  }
  m = /^主会话和 (\d+) 个工作会话待核实：请用户在 DSH 主会话点「桥接」，按原任务号核对并本人确认已停再解除，不要换 requestId 重发。独立新任务可用 sessionId:"new" 另开，接着问旧会话前先核实。$/.exec(text)
  if (m) {
    return `Primary session and ${plural(m[1]!, 'work session', 'work sessions')} await review: open "Bridge" in the DSH primary session, check by original job ID, and confirm stopped before resuming; do not resubmit with a new requestId. Independent new jobs can use sessionId:"new"; review old sessions before following up.`
  }
  m = /^主会话和 (\d+) 个工作会话待核实：请在 DSH 按原任务号核对并本人确认已停止，再解除会话暂停，不要重发。$/.exec(text)
  if (m) {
    return `Primary session and ${plural(m[1]!, 'work session', 'work sessions')} await review: verify by original job ID in DSH and confirm stopped before resuming the session; do not resubmit.`
  }
  m = /^已连接且可发单：新任务照常可以派，用 bridge_submit 发单；另有 (\d+) 个工作会话待核实，接着问旧会话前先请用户在 DSH 核实，不要重发。$/.exec(text)
  if (m) {
    return `Connected and ready to send: new jobs can be submitted with bridge_submit; ${plural(m[1]!, 'work session awaits', 'work sessions await')} review — review in DSH before following up on old sessions, and do not resubmit.`
  }

  // DesktopProbe startup issues with sanitized child stderr tail
  m = /^Bridge 未完成 MCP 握手（子进程输出：([\s\S]+)）。$/.exec(text)
  if (m) {
    return `Bridge did not complete the MCP handshake (child output: ${m[1]}).`
  }
  m = /^未读到 Bridge 工具清单（子进程输出：([\s\S]+)）。$/.exec(text)
  if (m) {
    return `Could not read the Bridge tool list (child output: ${m[1]}).`
  }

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

  return text
}

/**
 * Localize CLI text according to `locale`.
 * When `locale === 'zh'`, returns `text` untouched byte-for-byte.
 * When `locale === 'en'`, translates known diagnostic/maintenance copy
 * (including composed suffixes such as review counts, official balance notices,
 * and version upgrade hints) into natural English.
 */
export function localizeCliText(text: string, locale: CliLocale): string {
  if (locale !== 'en' || typeof text !== 'string' || text.length === 0) return text
  const direct = EXACT_EN.get(text)
  if (direct !== undefined) return direct

  // Strip known composed suffixes in reverse order (upgrade note, official balance note, review suffix)
  let base = text
  let upgradeEn: string | undefined
  let officialEn: string | undefined
  let reviewEn: string | undefined

  const stripUpgrade = () => {
    if (base.endsWith(UPGRADE_PLUGIN_ZH)) {
      base = base.slice(0, -UPGRADE_PLUGIN_ZH.length)
      upgradeEn = UPGRADE_PLUGIN_EN
    } else if (base.endsWith(UPGRADE_CONNECTOR_ZH)) {
      base = base.slice(0, -UPGRADE_CONNECTOR_ZH.length)
      upgradeEn = UPGRADE_CONNECTOR_EN
    }
  }
  stripUpgrade()
  if (base.endsWith(OFFICIAL_BALANCE_ZH)) {
    base = base.slice(0, -OFFICIAL_BALANCE_ZH.length)
    officialEn = OFFICIAL_BALANCE_EN
  }
  if (!upgradeEn) stripUpgrade()

  const reviewMatch = REVIEW_SUFFIX_RE.exec(base)
  if (reviewMatch) {
    base = base.slice(0, -reviewMatch[0].length)
    reviewEn = `${plural(reviewMatch[1]!, 'work session also awaits', 'work sessions also await')} review — review in DSH before following up on old sessions.`
  }

  const parts: string[] = []
  if (base.length > 0) parts.push(translateSingle(base))
  if (reviewEn) parts.push(reviewEn)
  if (officialEn) parts.push(officialEn)
  if (upgradeEn) parts.push(upgradeEn)
  return parts.join(' ')
}
