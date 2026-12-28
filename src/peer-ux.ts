/**
 * Pure UX helpers for `peer check` (offline read-only readiness formatting and next steps)
 * and `peer acp-template` (copyable standalone ACP onboarding guide using placeholder paths).
 *
 * Zero filesystem writes, zero SQLite imports, zero network/port access, and zero reads of
 * real personal/home paths or runtime executables.
 */
import type { CliLocale } from './cli-i18n.ts'

export type PeerPlatform = 'posix' | 'win32'
export type PeerDirection = 'in' | 'out' | 'both'
export type PeerStandaloneBilling = 'subscription' | 'local'
export type AcpTemplateBilling = PeerStandaloneBilling | 'unconfirmed'

export type PeerCheckStatus =
  | 'ready'
  | 'node_unsupported'
  | 'private_dir_unverified'
  | 'dir_not_specified'
  | 'not_paired'
  | 'unsafe_dir'
  | 'sqlite_unavailable'
  | 'state_error'
  | 'billing_unverified'
  | 'payg_blocked'
  | 'not_authorized'
  | 'needs_attention'
  | 'workspace_invalid'
  | 'acp_cmd_invalid'

export interface PeerCheckSummary {
  readonly peersChecked: boolean
  readonly peers: readonly string[] | null
  readonly dbChecked: boolean
  readonly activeGrants: number | null
  readonly pendingRevocations: number | null
  readonly activeEdges: number | null
  readonly uncertainEdges: number | null
  readonly unverifiedBillingGrants: number | null
  readonly paygGrants: number | null
}

export interface PeerCheckChecks {
  readonly node: 'ok' | 'unsupported'
  readonly privateDirPolicy: 'ok' | 'unverified'
  readonly dir: 'not_specified' | 'missing' | 'unsafe' | 'ok' | 'skipped'
  readonly sqlite: 'lazy' | 'ok' | 'unavailable' | 'error'
  readonly pairing: 'not_checked' | 'unpaired' | 'paired' | 'unsafe' | 'corrupt'
  readonly grants: 'not_checked' | 'none' | 'billing_unverified' | 'payg_only' | 'revoked' | 'ok'
  readonly workspace?: 'ok' | 'mismatch' | 'invalid'
  readonly acpCommand?: 'ok' | 'readable_unverified' | 'missing' | 'not_file' | 'not_readable' | 'not_executable'
}

export interface PeerCheckView {
  readonly ready: boolean
  readonly checkStatus: PeerCheckStatus
  readonly offline: true
  readonly readOnly: true
  readonly transport: 'windows-named-pipe' | 'unix-domain-socket'
  readonly checks: PeerCheckChecks
  readonly summary: PeerCheckSummary
  readonly nextSteps: readonly string[]
}

export interface PeerCheckNextStepsContext {
  readonly windows: boolean
  readonly hasDirFlag: boolean
  readonly hasPeerFilter: boolean
  readonly instanceId?: string
  readonly peerId?: string
  readonly directionFilter?: PeerDirection
  readonly paygDirection?: PeerDirection
  readonly otherPaygDirection?: PeerDirection
  readonly unverifiedDirection?: PeerDirection
}

export interface AcpTemplateOptions {
  readonly platform: PeerPlatform
  readonly direction: PeerDirection
  readonly billing?: PeerStandaloneBilling
  readonly instance: string
  readonly peer: string
  readonly alias: string
  readonly peerAlias: string
  readonly acpArgs: readonly string[]
  readonly explicitFlags?: {
    readonly platform?: boolean
    readonly direction?: boolean
    readonly instance?: boolean
    readonly peer?: boolean
    readonly alias?: boolean
    readonly peerAlias?: boolean
    readonly lang?: CliLocale
  }
}

export interface AcpTemplateConfirmCommand {
  readonly billing: PeerStandaloneBilling
  readonly command: string
  readonly args: readonly string[]
}

export interface AcpTemplateStep {
  readonly id:
    | 'confirm-billing-local'
    | 'confirm-billing-subscription'
    | 'prepare'
    | 'check'
    | 'pair'
    | 'serve'
    | 'dry-run'
    | 'send'
    | 'status'
    | 'revoke'
  readonly title: string
  readonly detail?: string
  readonly command?: string
  readonly args?: readonly string[]
}

export interface AcpTemplateView {
  readonly platform: PeerPlatform
  readonly readOnly: true
  readonly writesConfig: false
  readonly billingConfirmed: boolean
  readonly previewOnly: boolean
  readonly billingNotice?: string
  readonly confirmBillingCommands?: readonly AcpTemplateConfirmCommand[]
  readonly placeholders: {
    readonly node: string
    readonly entry: string
    readonly dir: string
    readonly workspace: string
    readonly acpCmd: string
  }
  readonly binding: {
    readonly direction: PeerDirection
    readonly billing: AcpTemplateBilling
    readonly senderId: string
    readonly receiverId: string
    readonly receiverAlias: string
    readonly senderAlias: string
    readonly acpArgs: readonly string[]
  }
  readonly steps: readonly AcpTemplateStep[]
  readonly notes: readonly string[]
}

const PLACEHOLDERS: Record<PeerPlatform, AcpTemplateView['placeholders']> = {
  posix: {
    node: '/path/to/dsh/node',
    entry: '/path/to/dsh-bridge.mjs',
    dir: '/path/to/peer-private',
    workspace: '/path/to/workspace',
    acpCmd: '/path/to/acp-agent',
  },
  win32: {
    node: 'C:\\path\\to\\dsh\\node.exe',
    entry: 'C:\\path\\to\\dsh-bridge.mjs',
    dir: 'C:\\path\\to\\peer-private',
    workspace: 'C:\\path\\to\\workspace',
    acpCmd: 'C:\\path\\to\\acp-agent.exe',
  },
}

function quoteShellToken(value: string, platform: PeerPlatform): string {
  if (/^[A-Za-z0-9_.:/@=+-]+$/.test(value)) return value
  if (platform === 'win32') return "'" + value.replace(/['\u2018-\u201b]/g, '$&$&') + "'"
  return "'" + value.replaceAll("'", "'\\''") + "'"
}

function formatPeerCommand(
  placeholders: AcpTemplateView['placeholders'],
  peerArgs: readonly string[],
  platform: PeerPlatform,
): string {
  const q = (token: string) => quoteShellToken(token, platform)
  const parts = [q(placeholders.node), q(placeholders.entry), 'peer', ...peerArgs.map(q)]
  return platform === 'win32' ? `& ${parts.join(' ')}` : parts.join(' ')
}

export function formatPeerHelpNotes(locale: CliLocale): string {
  if (locale === 'en') {
    return 'check exit codes: 0 ready; 1 action needed (unpaired before pair is expected); 2 invalid arguments. Without --billing, acp-template prints a side-effect-free preview only and never claims subscription; re-run with --billing local or --billing subscription for full steps. The bridge only records your billing declaration and does not verify upstream billing.'
  }
  return 'check 退出码：0 已就绪；1 未就绪（配对前检查未配对返回 1 属正常）；2 参数错误。acp-template 未指定 --billing 时仅输出无副作用预览，不默认声明 subscription，请确认费用来源后用 --billing local 或 --billing subscription 重跑；桥只记录你的声明，不验证上游账单。'
}

export function buildAcpTemplate(options: AcpTemplateOptions, locale: CliLocale): AcpTemplateView {
  const en = locale === 'en'
  const t = (zh: string, english: string) => (en ? english : zh)
  const { platform, direction, billing, instance, peer, alias, peerAlias, acpArgs, explicitFlags } = options
  const placeholders = PLACEHOLDERS[platform]
  const winFlag = platform === 'win32' ? ['--private-dir-verified'] : []

  // Align strictly with peer-cli.ts `pair`, `serve`, `send`, and `revoke` semantics.
  const senderId = direction === 'in' ? peer : instance
  const receiverId = direction === 'in' ? instance : peer
  const sampleText = t('请只读检查当前工作区并汇报摘要', 'Read-only check of the workspace and report a brief summary')
  const acpArgFlags = acpArgs.flatMap(arg => ['--acp-arg', arg])

  const checkArgs = [
    'check', '--dir', placeholders.dir, '--instance', instance, '--peer', peer,
    '--direction', direction, '--cwd', placeholders.workspace, '--acp-cmd', placeholders.acpCmd, ...winFlag,
  ]
  const statusArgs = ['status', '--dir', placeholders.dir, ...winFlag]

  const notes: string[] = [
    t(
      '本命令只打印示例模板，不写入任何用户配置、不访问个人目录、不新建数据库，也不启动任何进程。',
      'This command only prints an example guide; it writes no user config, touches no personal directories, creates no database, and launches no processes.',
    ),
    t(
      '请把上方示例占位路径替换为你的本机绝对路径（不要使用相对路径、符号链接或网络共享路径）。',
      'Replace the example placeholder paths above with your own local absolute paths (never relative paths, symlinks, or network shares).',
    ),
    t(
      '本机互桥默认关闭；只有运行 peer serve 时才会监听本机管道/套接字并接受任务（零 TCP/UDP 端口）。',
      'Local peering is off by default; only peer serve listens on a local pipe/socket to accept tasks (zero TCP/UDP ports).',
    ),
    t(
      '独立 ACP 接收端以空 PATH 和 mcpServers: [] 启动目标程序；请确保目标程序自身启用只读权限并限定在已授权工作区内。',
      'The standalone ACP receiver spawns the target executable with an empty PATH and mcpServers: []; configure the target agent itself to enforce read-only workspace limits.',
    ),
    t(
      '独立接收端仅接受 local 或 subscription 费用来源声明，不支持按量计费（payg）。桥只记录你在配对时填写的声明，不验证上游账单；请先在对端自行核实实际计费方式。',
      'The standalone receiver accepts only local or subscription billing declarations; pay-as-you-go (payg) is blocked. The bridge only records the declaration you provide and does not verify upstream billing; verify the peer billing mode yourself first.',
    ),
  ]

  if (platform === 'win32') {
    notes.push(
      t(
        'Windows 离线检查只能确认 --acp-cmd 为可读普通文件，可读不等于可执行（独立接收端不使用 shell 启动）；请确认它是可直接运行的本机可执行程序（如 .exe）。',
        'On Windows, offline checks only confirm that --acp-cmd is a readable regular file; readable does not mean executable (the standalone receiver spawns without a shell). Ensure it is a directly runnable local executable (such as .exe).',
      ),
    )
  }

  if (direction === 'both') {
    notes.push(
      t(
        '当前模板启用了双向授权（both）；如需反向发单，可在另一端交换 --instance / --peer 与 --alias / --peer-alias。',
        'Bidirectional pairing (both) is enabled; for the reverse direction, swap --instance / --peer and --alias / --peer-alias on the opposite side.',
      ),
    )
  }
  if (direction === 'in') {
    notes.push(
      t(
        '当前模板仅授权入站（in）：本机以 --instance 接收，发送示例需由对端在另一终端运行。',
        'Inbound-only pairing (in): this side receives as --instance, and the send examples are run from the sender side in another terminal.',
      ),
    )
  }

  // Without explicit --billing, never claim subscription and never emit pair/serve/send/revoke steps.
  if (!billing) {
    const rerunBaseArgs: string[] = ['acp-template']
    if (explicitFlags?.platform) rerunBaseArgs.push('--platform', platform)
    if (explicitFlags?.instance || (!explicitFlags && instance !== 'local')) rerunBaseArgs.push('--instance', instance)
    if (explicitFlags?.peer || (!explicitFlags && peer !== 'acp-peer')) rerunBaseArgs.push('--peer', peer)
    if (explicitFlags?.alias || (!explicitFlags && alias !== 'acp-receiver')) rerunBaseArgs.push('--alias', alias)
    if (explicitFlags?.peerAlias || (!explicitFlags && peerAlias !== 'local-sender')) rerunBaseArgs.push('--peer-alias', peerAlias)
    if (explicitFlags?.direction || (!explicitFlags && direction !== 'out')) rerunBaseArgs.push('--direction', direction)
    rerunBaseArgs.push(...acpArgFlags)
    if (explicitFlags?.lang) rerunBaseArgs.push('--lang', explicitFlags.lang)

    const rerunLocalArgs = [...rerunBaseArgs, '--billing', 'local']
    const rerunSubArgs = [...rerunBaseArgs, '--billing', 'subscription']
    const rerunLocalCmd = formatPeerCommand(placeholders, rerunLocalArgs, platform)
    const rerunSubCmd = formatPeerCommand(placeholders, rerunSubArgs, platform)

    const billingNotice = t(
      '尚未指定 --billing，本模板不会替你默认声明 subscription，也不会生成配对（pair）、接收（serve）或发送（send）命令。请先确认对端费用来源，再按下方两条命令之一重跑（--billing local 或 --billing subscription）以获取完整步骤；桥只记录你的声明，不验证上游账单。',
      '--billing was not specified. This preview never claims subscription on your behalf and omits pair, serve, and send commands. Confirm the peer billing source first, then re-run one of the two commands below (--billing local or --billing subscription) to print the full steps; the bridge only records your declaration and does not verify upstream billing.',
    )

    const confirmBillingCommands: AcpTemplateConfirmCommand[] = [
      { billing: 'local', command: rerunLocalCmd, args: rerunLocalArgs },
      { billing: 'subscription', command: rerunSubCmd, args: rerunSubArgs },
    ]

    const previewSteps: AcpTemplateStep[] = [
      {
        id: 'confirm-billing-local',
        title: t('请确认对端为本地运行（local）后，重跑以下命令生成完整接入步骤', 'After confirming local billing, re-run this command for the full setup steps'),
        detail: t('仅生成向导文本，不写配置、不建库；桥只记录你声明的费用来源，不验证上游账单。', 'Prints the full guide only without writing files or creating databases; the bridge only records your billing declaration and does not verify upstream billing.'),
        command: rerunLocalCmd,
        args: rerunLocalArgs,
      },
      {
        id: 'confirm-billing-subscription',
        title: t('请确认对端为订阅制（subscription）后，重跑以下命令生成完整接入步骤', 'After confirming subscription billing, re-run this command for the full setup steps'),
        detail: t('仅在确认对端走订阅且不会静默按量扣费后执行；本命令仍不写配置、不建库，桥也不验证上游账单。', 'Run only after confirming subscription billing with no silent pay-as-you-go fallback; prints the guide only and the bridge does not verify upstream billing.'),
        command: rerunSubCmd,
        args: rerunSubArgs,
      },
      {
        id: 'check',
        title: t('无副作用预览：离线只读自检（不打开端口、不新建目录或库）', 'Side-effect-free preview: offline read-only check (no ports, no directory or database created)'),
        detail: t('配对前运行会报告未配对并返回退出码 1（属正常预期，不会修改磁盘）；请先完成配对并通过 peer check 自检（退出码 0），之后再按需用 peer status 查看授权与在途任务。', 'Before pairing, this reports not paired and exits with code 1 (expected; nothing is written to disk). Complete pairing and pass peer check (exit code 0) first; only use peer status afterward to inspect grants and in-flight jobs.'),
        command: formatPeerCommand(placeholders, checkArgs, platform),
        args: checkArgs,
      },
    ]

    return {
      platform,
      readOnly: true,
      writesConfig: false,
      billingConfirmed: false,
      previewOnly: true,
      billingNotice,
      confirmBillingCommands,
      placeholders,
      binding: {
        direction,
        billing: 'unconfirmed',
        senderId,
        receiverId,
        receiverAlias: alias,
        senderAlias: peerAlias,
        acpArgs: [...acpArgs],
      },
      steps: previewSteps,
      notes,
    }
  }

  const pairArgs = [
    'pair', '--dir', placeholders.dir, '--instance', instance, '--peer', peer,
    '--direction', direction, '--billing', billing, '--workspace', placeholders.workspace, ...winFlag,
  ]
  const serveArgs = [
    'serve', '--dir', placeholders.dir, '--instance', receiverId, '--peer', senderId,
    '--alias', alias, '--peer-alias', peerAlias, '--cwd', placeholders.workspace,
    '--acp-cmd', placeholders.acpCmd, ...acpArgFlags, ...winFlag,
  ]
  const dryRunArgs = [
    'send', '--dir', placeholders.dir, '--to', receiverId, '--peer-alias', alias,
    '--cwd', placeholders.workspace, '--text', sampleText, '--dry-run', ...winFlag,
  ]
  const sendArgs = [
    'send', '--dir', placeholders.dir, '--to', receiverId, '--peer-alias', alias,
    '--cwd', placeholders.workspace, '--text', sampleText, ...winFlag,
  ]
  const revokeArgs = [
    'revoke', '--dir', placeholders.dir, '--peer', peer, '--direction', direction, ...winFlag,
  ]

  const prepareCommand = platform === 'win32'
    ? `New-Item -ItemType Directory -Path ${quoteShellToken(placeholders.dir, 'win32')} -Force`
    : `mkdir -m 700 -p ${quoteShellToken(placeholders.dir, 'posix')}`

  const prepareDetail = platform === 'win32'
    ? t(
      '创建一对工具专用的本机私有目录，并在文件属性 -> 安全中确认仅当前用户可访问，再使用 --private-dir-verified。',
      'Create a dedicated local private directory for this pair and confirm in Properties -> Security that only your account can access it before using --private-dir-verified.',
    )
    : t(
      '创建一对工具专用的本机私有目录（权限 0700，非符号链接）；互桥记录文件保持 0600。',
      'Create a dedicated local private directory (mode 0700, not a symlink) for this pair; state files stay mode 0600.',
    )

  const serveDetailBase = t(
    '该命令会在当前终端前台持续监听；请保持此终端运行，并在另一个终端执行后续预览、发送或状态检查。',
    'This command stays running in the foreground; keep this terminal open and run the preview, send, or status commands in another terminal.',
  )
  const serveDetail = acpArgs.length
    ? serveDetailBase
    : `${serveDetailBase} ${t('如 ACP 程序需要只读或启动参数，可重复追加 --acp-arg <参数>。', 'Repeat --acp-arg <ARG> if your ACP program needs read-only or startup flags.')}`

  const steps: AcpTemplateStep[] = [
    {
      id: 'prepare',
      title: t('准备私有目录（每对工具独立一个）', 'Prepare a private directory (one per pair)'),
      detail: prepareDetail,
      command: prepareCommand,
    },
    {
      id: 'check',
      title: t('离线只读自检（不打开端口、不新建目录或库）', 'Offline read-only check (no ports, no directory or database created)'),
      detail: t(
        '配对前运行会报告未配对并返回退出码 1（属正常预期，不会新建目录或库）；完成下方 pair 后重跑会返回退出码 0。',
        'Before pairing, this reports not paired and exits with code 1 (expected; no directory or database is created). Re-running after pair exits with code 0.',
      ),
      command: formatPeerCommand(placeholders, checkArgs, platform),
      args: checkArgs,
    },
    {
      id: 'pair',
      title: t('登记配对、费用来源声明与允许的工作目录', 'Pair and record your billing declaration plus workspace'),
      detail: t(
        '运行后会显示 6 位核对码，请在两端人工核对一致。注意：桥只记录你声明的费用来源，不验证上游账单。',
        'Compare the 6-digit check code printed on both sides. Note: the bridge only records your declared billing source and does not verify upstream billing.',
      ),
      command: formatPeerCommand(placeholders, pairArgs, platform),
      args: pairArgs,
    },
    {
      id: 'serve',
      title: t('在接收端终端前台启动独立 ACP 监听（保持运行，按 Ctrl+C 退出）', 'Start the standalone ACP receiver in the foreground (keep running; Ctrl+C to exit)'),
      detail: serveDetail,
      command: formatPeerCommand(placeholders, serveArgs, platform),
      args: serveArgs,
    },
    {
      id: 'dry-run',
      title: t('在另一个终端发送前先预览（不发单、不启动 ACP）', 'Preview from another terminal before sending (no dispatch, no ACP launch)'),
      detail: t('请保持 peer serve 终端继续运行，在另一个终端执行本预览命令。', 'Keep the peer serve terminal running and run this preview command in another terminal.'),
      command: formatPeerCommand(placeholders, dryRunArgs, platform),
      args: dryRunArgs,
    },
    {
      id: 'send',
      title: t('在另一个终端向接收端发送单笔任务', 'Send one task to the receiver from another terminal'),
      detail: t('请保持 peer serve 终端继续运行，在另一个终端执行本发送命令。', 'Keep the peer serve terminal running and run this send command in another terminal.'),
      command: formatPeerCommand(placeholders, sendArgs, platform),
      args: sendArgs,
    },
    {
      id: 'status',
      title: t('只读查看已发现公告别名、授权与在途任务（完成配对并通过 peer check 自检后使用）', 'Inspect discovered announcement aliases, active grants, and in-flight jobs (after pairing and passing peer check)'),
      detail: t('仅在完成配对并通过 peer check 自检后，在另一个终端按需只读运行（不会新建目录或库）；发现公告仅表示未过期公告文件，不代表已探测到接收端存活。', 'Run read-only in another terminal only after pairing and passing peer check (creates no directory or database); discovered announcements reflect unexpired beacon files only, not a liveness probe.'),
      command: formatPeerCommand(placeholders, statusArgs, platform),
      args: statusArgs,
    },
    {
      id: 'revoke',
      title: t('随时按精准方向立即撤权', 'Revoke authorization immediately for the specified direction'),
      command: formatPeerCommand(placeholders, revokeArgs, platform),
      args: revokeArgs,
    },
  ]

  return {
    platform,
    readOnly: true,
    writesConfig: false,
    billingConfirmed: true,
    previewOnly: false,
    placeholders,
    binding: {
      direction,
      billing,
      senderId,
      receiverId,
      receiverAlias: alias,
      senderAlias: peerAlias,
      acpArgs: [...acpArgs],
    },
    steps,
    notes,
  }
}

export function formatAcpTemplateText(title: string, view: AcpTemplateView, locale: CliLocale): string {
  const en = locale === 'en'
  const t = (zh: string, english: string) => (en ? english : zh)
  const p = view.placeholders
  const billingLabel = view.binding.billing === 'unconfirmed'
    ? t('未确认（仅无副作用预览）', 'unconfirmed (side-effect-free preview only)')
    : `${view.binding.billing}${t('（用户声明）', ' (declared)')}`

  const lines: string[] = [
    title,
    `${t('平台', 'Platform')}  ${view.platform}   ${t('方向', 'Direction')}  ${view.binding.direction}   ${t('费用来源', 'Billing')}  ${billingLabel}`,
  ]

  if (!view.billingConfirmed && view.billingNotice) {
    lines.push('', t('需要确认费用来源：', 'Billing confirmation required:'), `  ${view.billingNotice}`)
  }

  lines.push(
    '',
    t('示例占位路径（请替换为本机绝对路径）：', 'Example placeholder paths (replace with your local absolute paths):'),
    `  node       ${p.node}`,
    `  entry      ${p.entry}`,
    `  dir        ${p.dir}`,
    `  workspace  ${p.workspace}`,
    `  acp-cmd    ${p.acpCmd}`,
    '',
    view.billingConfirmed
      ? t('接入步骤：', 'Steps:')
      : t('无副作用预览与确认步骤：', 'Side-effect-free preview and confirmation steps:'),
  )

  view.steps.forEach((step, index) => {
    lines.push(`${index + 1}. ${step.title}`)
    if (step.detail) lines.push(`   ${step.detail}`)
    if (step.command) lines.push(`   ${step.command}`)
  })

  lines.push('', t('安全与边界提示：', 'Safety notes:'))
  for (const note of view.notes) lines.push(`- ${note}`)
  return lines.join('\n')
}

export function buildPeerCheckNextSteps(
  view: Omit<PeerCheckView, 'nextSteps'>,
  context: PeerCheckNextStepsContext,
  locale: CliLocale,
): string[] {
  const en = locale === 'en'
  const t = (zh: string, english: string) => (en ? english : zh)
  const winFlag = context.windows ? ' --private-dir-verified' : ''
  const dirPlaceholder = context.windows ? 'C:\\path\\to\\peer-private' : '/path/to/peer-private'
  const wsPlaceholder = context.windows ? 'C:\\path\\to\\workspace' : '/path/to/workspace'
  const instanceToken = context.instanceId ?? '<INSTANCE_ID>'
  const peerToken = context.peerId ?? '<PEER_ID>'
  const steps: string[] = []
  const add = (step: string) => {
    if (!steps.includes(step)) steps.push(step)
  }

  if (view.checks.node === 'unsupported') {
    add(t(
      '请改用 DSH 自带的 Node 24 及以上版本运行 node dsh-bridge.mjs peer 命令。',
      'Re-run node dsh-bridge.mjs peer commands using DSH bundled Node 24+ runtime.',
    ))
  }

  if (view.checks.privateDirPolicy === 'unverified') {
    add(
      context.windows
        ? t(
          `Windows 上请先确认私有目录仅本人可访问，再加 --private-dir-verified 重新检查（例如 node dsh-bridge.mjs peer check --dir ${dirPlaceholder} --private-dir-verified）。`,
          `On Windows, verify that only your account can access the private directory, then re-run with --private-dir-verified (for example: node dsh-bridge.mjs peer check --dir ${dirPlaceholder} --private-dir-verified).`,
        )
        : t(
          '当前环境禁用了私有目录校验，请在确认目录隔离后重试。',
          'Private directory verification is disabled in this environment; re-enable it after confirming directory isolation.',
        ),
    )
  }

  if (view.checks.dir === 'not_specified') {
    add(t(
      `本机互桥默认关闭且不会自动扫描个人目录。请为一对工具选定私有目录并运行 node dsh-bridge.mjs peer check --dir ${dirPlaceholder}${winFlag}（配对前检查未配对返回退出码 1 属正常预期）。`,
      `Local peering is off by default and never scans personal directories automatically. Choose a private directory per pair and run: node dsh-bridge.mjs peer check --dir ${dirPlaceholder}${winFlag} (exit code 1 when unpaired before pairing is expected).`,
    ))
    add(t(
      '如需接入独立 ACP 程序，可先运行 node dsh-bridge.mjs peer acp-template 查看无副作用预览，再按提示指定 --billing local 或 --billing subscription。',
      'To configure a standalone ACP agent, run node dsh-bridge.mjs peer acp-template for a side-effect-free preview, then re-run with --billing local or --billing subscription.',
    ))
  }

  if (view.checks.dir === 'unsafe') {
    add(
      context.windows
        ? t(
          '目标目录不是安全的本机真实目录（或为符号链接/联接）。请改用仅本人可访问的本机普通目录后重试。',
          'The target directory is not a safe local directory (or is a symlink/junction). Use a regular local directory private to your account and retry.',
        )
        : t(
          '目标目录权限或类型不安全（须为本人拥有的非符号链接目录且权限为 0700）。请执行 chmod 700 或更换私有目录后重试。',
          'The target directory is unsafe (must be a non-symlink directory owned by you with mode 0700). Run chmod 700 or choose another private directory and retry.',
        ),
    )
  }

  if (view.checks.sqlite === 'unavailable') {
    add(t(
      '检测到已有 pair.sqlite，但当前 Node 运行时缺少 node:sqlite（因此数据库统计显示未检查）。请改用带 node:sqlite 的 Node 24+（如 DSH 自带 Node 24）重试。',
      'An existing pair.sqlite was found, but this Node runtime lacks node:sqlite (so database stats are not checked). Re-run with Node 24+ that includes node:sqlite (such as DSH bundled Node 24).',
    ))
  }

  if (view.checks.pairing === 'unsafe' || view.checks.pairing === 'corrupt' || view.checks.sqlite === 'error') {
    add(
      context.windows
        ? t(
          '无法安全读取互桥记录（文件损坏、符号链接、硬链接或残留 -wal 缺 -shm；数据库统计显示未检查）。请检查私有目录文件完整性，不要对外分享其中的文件。',
          'Peer state files could not be read safely (corrupt database, symlink, hard link, or orphan -wal without -shm; database stats are not checked). Inspect directory integrity and never share its files.',
        )
        : t(
          '无法安全读取互桥记录（文件损坏、权限非 0600、符号链接或残留 -wal 缺 -shm；数据库统计显示未检查）。请检查权限（chmod 600）与文件完整性，不要对外分享其中的文件。',
          'Peer state files could not be read safely (corrupt database, mode not 0600, symlink, or orphan -wal without -shm; database stats are not checked). Check permissions (chmod 600) and file integrity; never share its files.',
        ),
    )
  }

  if (view.checks.dir === 'missing' || view.checks.pairing === 'unpaired') {
    const pairDir = context.directionFilter ?? 'out'
    add(t(
      '当前尚未配对（本次检查未新建目录或数据库；配对前检查未配对返回退出码 1 属正常预期，完成配对后重跑返回退出码 0）。请先确认对端实际费用来源（桥只记录你的声明，不验证上游账单），再二选一执行配对：',
      'No pairing exists yet (this check created no directory or database; exit code 1 before pairing is expected, and re-running after pairing exits with 0). Verify the peer actual billing source first (the bridge only records your declaration and does not verify upstream billing), then run one of:',
    ))
    add(t(
      `若对端为本地运行（local）：node dsh-bridge.mjs peer pair --dir ${dirPlaceholder} --instance ${instanceToken} --peer ${peerToken} --direction ${pairDir} --billing local --workspace ${wsPlaceholder}${winFlag}`,
      `For local billing: node dsh-bridge.mjs peer pair --dir ${dirPlaceholder} --instance ${instanceToken} --peer ${peerToken} --direction ${pairDir} --billing local --workspace ${wsPlaceholder}${winFlag}`,
    ))
    add(t(
      `若对端为订阅制（subscription）：node dsh-bridge.mjs peer pair --dir ${dirPlaceholder} --instance ${instanceToken} --peer ${peerToken} --direction ${pairDir} --billing subscription --workspace ${wsPlaceholder}${winFlag}`,
      `For subscription billing: node dsh-bridge.mjs peer pair --dir ${dirPlaceholder} --instance ${instanceToken} --peer ${peerToken} --direction ${pairDir} --billing subscription --workspace ${wsPlaceholder}${winFlag}`,
    ))
    add(t(
      '如需完整独立 ACP 接入步骤，请先运行 node dsh-bridge.mjs peer acp-template 查看预览，或直接指定 --billing local 或 --billing subscription。',
      'For the full standalone ACP onboarding sequence, run node dsh-bridge.mjs peer acp-template to preview, or pass --billing local or --billing subscription.',
    ))
  }

  if (view.summary.dbChecked && view.summary.uncertainEdges !== null && view.summary.uncertainEdges > 0) {
    add(t(
      `存在 ${view.summary.uncertainEdges} 笔待核实（uncertain）任务：请先在终端运行 node dsh-bridge.mjs peer status --dir ${dirPlaceholder}${winFlag} 并在接收端核实状态，不要重发。`,
      `${view.summary.uncertainEdges} uncertain job(s) require verification: run node dsh-bridge.mjs peer status --dir ${dirPlaceholder}${winFlag} and check the receiver before taking action. Do not resend.`,
    ))
  }

  if (view.summary.dbChecked && view.summary.pendingRevocations !== null && view.summary.pendingRevocations > 0) {
    add(t(
      `存在 ${view.summary.pendingRevocations} 项待对端核销的撤权记录：请重启或重连对端完成核销，期间不要在已撤权方向发单。`,
      `${view.summary.pendingRevocations} pending revocation(s) await peer reconciliation: restart or reconnect the peer to settle them and do not dispatch on revoked grants.`,
    ))
  }

  if (view.checks.grants === 'billing_unverified') {
    if (context.peerId && context.unverifiedDirection) {
      add(t(
        '费用来源尚未核实。请先在对端确认实际计费方式（桥只记录你的声明，不验证上游账单），再二选一登记：',
        'Billing source is still unverified. Confirm the peer actual billing mode first (the bridge only records your declaration and does not verify upstream billing), then run one of:',
      ))
      add(t(
        `若为本地运行（local）：node dsh-bridge.mjs peer pair --dir ${dirPlaceholder} --instance ${instanceToken} --peer ${context.peerId} --direction ${context.unverifiedDirection} --billing local${winFlag}`,
        `For local billing: node dsh-bridge.mjs peer pair --dir ${dirPlaceholder} --instance ${instanceToken} --peer ${context.peerId} --direction ${context.unverifiedDirection} --billing local${winFlag}`,
      ))
      add(t(
        `若为订阅制（subscription）：node dsh-bridge.mjs peer pair --dir ${dirPlaceholder} --instance ${instanceToken} --peer ${context.peerId} --direction ${context.unverifiedDirection} --billing subscription${winFlag}`,
        `For subscription billing: node dsh-bridge.mjs peer pair --dir ${dirPlaceholder} --instance ${instanceToken} --peer ${context.peerId} --direction ${context.unverifiedDirection} --billing subscription${winFlag}`,
      ))
    } else {
      add(t(
        '费用来源尚未核实。请先带 --peer <PEER_ID> 搭配 --direction out 或 --direction in 重跑 peer check 定位具体方向，确认对端实际计费方式后（桥只记录声明，不验证上游账单），再用 peer pair 指定 --billing local 或 --billing subscription 登记。',
        'Billing source is still unverified. Re-run peer check with --peer <PEER_ID> and --direction out or --direction in to identify the exact direction, confirm the peer actual billing mode (the bridge only records declarations and does not verify upstream billing), then run peer pair with --billing local or --billing subscription.',
      ))
    }
  } else if (view.checks.grants === 'payg_only') {
    if (context.peerId && context.paygDirection) {
      add(t(
        `独立接收端不支持按量计费（payg）。请仅撤掉该按量方向（务必保留 --direction ${context.paygDirection}，切勿省略 --direction 以免误撤另一方向）：node dsh-bridge.mjs peer revoke --dir ${dirPlaceholder} --peer ${context.peerId} --direction ${context.paygDirection}${winFlag}`,
        `The standalone receiver does not support pay-as-you-go (payg). Revoke only the payg direction (keep --direction ${context.paygDirection}; never omit --direction or the opposite direction will also be revoked): node dsh-bridge.mjs peer revoke --dir ${dirPlaceholder} --peer ${context.peerId} --direction ${context.paygDirection}${winFlag}`,
      ))
      add(t(
        `撤权后，先确认对端实际费用来源（桥只记录声明，不验证上游账单），再二选一重新配对：node dsh-bridge.mjs peer pair --dir ${dirPlaceholder} --instance ${instanceToken} --peer ${context.peerId} --direction ${context.paygDirection} --billing local --workspace ${wsPlaceholder}${winFlag} 或 node dsh-bridge.mjs peer pair --dir ${dirPlaceholder} --instance ${instanceToken} --peer ${context.peerId} --direction ${context.paygDirection} --billing subscription --workspace ${wsPlaceholder}${winFlag}`,
        `After revoking, verify the peer actual billing source (the bridge only records declarations and does not verify upstream billing), then re-pair with either: node dsh-bridge.mjs peer pair --dir ${dirPlaceholder} --instance ${instanceToken} --peer ${context.peerId} --direction ${context.paygDirection} --billing local --workspace ${wsPlaceholder}${winFlag} or node dsh-bridge.mjs peer pair --dir ${dirPlaceholder} --instance ${instanceToken} --peer ${context.peerId} --direction ${context.paygDirection} --billing subscription --workspace ${wsPlaceholder}${winFlag}`,
      ))
    } else {
      add(t(
        '独立接收端不支持按量计费（payg）。当前未指定 --peer，无法唯一确定受影响的按量方向；为避免误撤另一方向，暂不给出直接撤权命令。请先分别带 --peer <PEER_ID> 与 --direction out 或 --direction in 运行 peer check 确认按量方向，再仅对该方向带上精准 --direction 执行 peer revoke（切勿省略 --direction），随后确认费用来源并以 --billing local 或 --billing subscription 重新配对。',
        'The standalone receiver does not support pay-as-you-go (payg). Because --peer was not specified, the affected payg direction cannot be determined uniquely; no direct revoke command is shown to avoid revoking the opposite direction. Re-run peer check with --peer <PEER_ID> and --direction out or --direction in to confirm the payg direction, run peer revoke with that exact --direction (never omit --direction), then confirm billing and re-pair with --billing local or --billing subscription.',
      ))
    }
  } else if (view.checks.grants === 'revoked' || view.checks.grants === 'none') {
    add(
      context.hasPeerFilter
        ? t(
          '当前配对记录里没有与所指定的 --peer / --instance / --direction 匹配的有效授权。请核对编号与方向，确认对端费用来源后用 peer pair 指定 --billing local 或 --billing subscription 重新授权。',
          'No active authorized grant matches the specified --peer / --instance / --direction. Check the IDs and direction, confirm the peer billing source, and re-pair with peer pair using --billing local or --billing subscription.',
        )
        : t(
          '当前没有有效授权（可能已撤权）。请按需要的方向确认对端费用来源后，用 peer pair 指定 --billing local 或 --billing subscription 重新配对（桥只记录声明，不验证上游账单）。',
          'No active authorized grant is present (existing grants may be revoked). Confirm the peer billing source and re-pair the required direction with peer pair using --billing local or --billing subscription (the bridge only records declarations and does not verify upstream billing).',
        ),
    )
  }

  if (
    view.checks.grants !== 'payg_only' &&
    view.summary.dbChecked &&
    view.summary.paygGrants !== null &&
    view.summary.paygGrants > 0
  ) {
    if (context.peerId && context.otherPaygDirection) {
      add(t(
        `另有 ${view.summary.paygGrants} 条按量计费（payg）授权不能用于独立接收端；如需替换，请仅对该方向执行 node dsh-bridge.mjs peer revoke --dir ${dirPlaceholder} --peer ${context.peerId} --direction ${context.otherPaygDirection}${winFlag}（切勿省略 --direction，以免误撤另一方向），再以 --billing local 或 --billing subscription 重新配对。`,
        `${view.summary.paygGrants} other grant(s) use pay-as-you-go (payg) and cannot run on the standalone receiver; to replace it, revoke only that direction with node dsh-bridge.mjs peer revoke --dir ${dirPlaceholder} --peer ${context.peerId} --direction ${context.otherPaygDirection}${winFlag} (never omit --direction, or the opposite direction will be revoked), then re-pair with --billing local or --billing subscription.`,
      ))
    } else {
      add(t(
        `另有 ${view.summary.paygGrants} 条按量计费（payg）授权不能用于独立接收端；如需替换，请先用 --peer <PEER_ID> 搭配 --direction out 或 --direction in 运行 peer check 确认具体方向，再仅对该方向带精准 --direction 撤权（切勿省略 --direction，以免误撤另一方向）。`,
        `${view.summary.paygGrants} other grant(s) use pay-as-you-go (payg) and cannot run on the standalone receiver; before replacing it, run peer check with --peer <PEER_ID> and --direction out or --direction in to confirm the exact direction, then revoke only that direction with an explicit --direction (never omit --direction).`,
      ))
    }
  }

  if (view.checks.workspace === 'invalid') {
    add(t(
      '所指定的 --cwd 不存在、不是目录或属于禁止开放的位置（如整个盘符、用户主目录、临时根目录或系统/配置目录）。请换用具体的项目工作区目录。',
      'The specified --cwd is missing, not a directory, or in a forbidden location (drive root, user home, temp root, or system/settings directory). Choose a specific project workspace folder.',
    ))
  } else if (view.checks.workspace === 'mismatch') {
    add(t(
      '所指定的 --cwd 与已配对授权的工作区不一致。请改用配对时的工作区目录，或先对该方向带精准 --direction 撤权，再以新的 --workspace 重新配对。',
      'The specified --cwd does not match the paired grant workspace. Use the paired workspace folder, or revoke that specific direction with --direction first and re-pair with the new --workspace.',
    ))
  }

  if (view.checks.acpCommand === 'missing') {
    add(t(
      '所指定的 --acp-cmd 可执行文件不存在。请核对路径，或运行 node dsh-bridge.mjs peer acp-template 查看独立 ACP 示例。',
      'The specified --acp-cmd executable was not found. Check the path or run node dsh-bridge.mjs peer acp-template for a standalone ACP example.',
    ))
  } else if (view.checks.acpCommand === 'not_file') {
    add(t(
      '所指定的 --acp-cmd 不是普通文件。请指向本机可执行的 ACP 程序文件。',
      'The specified --acp-cmd is not a regular file. Point it to a local ACP executable file.',
    ))
  } else if (view.checks.acpCommand === 'not_readable') {
    add(t(
      '所指定的 --acp-cmd 文件不可读。请检查文件权限后重试。',
      'The specified --acp-cmd file is not readable. Check file permissions and retry.',
    ))
  } else if (view.checks.acpCommand === 'not_executable') {
    add(t(
      '所指定的 --acp-cmd 缺少可执行权限。请检查文件权限后重试。',
      'The specified --acp-cmd is not executable. Check file permissions and retry.',
    ))
  } else if (view.checks.acpCommand === 'readable_unverified') {
    add(t(
      'Windows 离线检查仅确认了 --acp-cmd 为可读普通文件，可读不等于可执行（独立接收端不使用 shell 启动）；请确认它是可直接运行的本机可执行程序，并在启动 peer serve 时核实。',
      'On Windows, offline checks only confirm that --acp-cmd is a readable regular file; readable does not mean executable (the standalone receiver spawns without a shell). Verify it is a directly runnable local executable when starting peer serve.',
    ))
  }

  if (view.ready) {
    if (view.summary.peersChecked && view.summary.peers && view.summary.peers.length > 0) {
      add(t(
        `在私有目录发现未过期的公告别名（${view.summary.peers.join(', ')}）；这仅表示存在未过期的发现公告文件，不代表已探测到接收端正在运行。确认接收端终端正在运行 peer serve 后，请在另一个终端先运行 node dsh-bridge.mjs peer send ... --dry-run 预览，再发送任务。`,
        `Found unexpired discovery announcement alias(es) (${view.summary.peers.join(', ')}); this only reflects unexpired announcement files in the private directory and does not probe whether a receiver is running. Once peer serve is running in the receiver terminal, run node dsh-bridge.mjs peer send ... --dry-run from another terminal before sending.`,
      ))
    } else {
      add(t(
        '离线配置已就绪，当前私有目录中未发现未过期的接收端公告文件。请先在一个终端前台启动 node dsh-bridge.mjs peer serve ...（可参考 node dsh-bridge.mjs peer acp-template），再在另一个终端先运行 node dsh-bridge.mjs peer send ... --dry-run 预览后发送。',
        'Offline configuration is ready, with no unexpired receiver announcement file found in the private directory. Start node dsh-bridge.mjs peer serve ... in one terminal (see node dsh-bridge.mjs peer acp-template), then open another terminal to preview with node dsh-bridge.mjs peer send ... --dry-run before sending.',
      ))
    }
    if (view.summary.dbChecked && view.summary.unverifiedBillingGrants !== null && view.summary.unverifiedBillingGrants > 0) {
      add(t(
        `另有 ${view.summary.unverifiedBillingGrants} 条授权尚未核实费用来源；启用该方向前请先在对端确认计费方式，再用 peer pair 指定 --billing local 或 --billing subscription 登记（桥只记录声明，不验证上游账单）。`,
        `${view.summary.unverifiedBillingGrants} other grant(s) still have unverified billing; confirm the peer billing mode first and record it with peer pair using --billing local or --billing subscription before using that direction (the bridge only records declarations and does not verify upstream billing).`,
      ))
    }
  }

  return steps
}

const CHECK_VALUE_LABELS: Record<string, readonly [string, string]> = {
  ok: ['通过', 'ok'],
  readable_unverified: ['仅确认可读（Windows 未验证可执行）', 'readable only (executability unverified on Windows)'],
  unsupported: ['不支持', 'unsupported'],
  unverified: ['未确认', 'unverified'],
  not_specified: ['未指定', 'not specified'],
  missing: ['不存在', 'missing'],
  unsafe: ['不安全', 'unsafe'],
  skipped: ['已跳过', 'skipped'],
  lazy: ['惰性未加载', 'lazy'],
  unavailable: ['不可用', 'unavailable'],
  error: ['读取失败', 'error'],
  not_checked: ['未检查', 'not checked'],
  unpaired: ['未配对', 'unpaired'],
  paired: ['已配对', 'paired'],
  corrupt: ['损坏', 'corrupt'],
  none: ['无有效授权', 'none'],
  billing_unverified: ['费用未核实', 'billing unverified'],
  payg_only: ['仅按量（已拦截）', 'payg only (blocked)'],
  revoked: ['已撤权', 'revoked'],
  mismatch: ['与授权不符', 'mismatch'],
  invalid: ['不可用', 'invalid'],
  not_file: ['非文件', 'not a file'],
  not_readable: ['不可读', 'not readable'],
  not_executable: ['不可执行', 'not executable'],
}

function labelOf(value: string, locale: CliLocale): string {
  const pair = CHECK_VALUE_LABELS[value]
  if (!pair) return value
  return pair[locale === 'en' ? 1 : 0]
}

export function formatPeerCheckText(title: string, view: PeerCheckView, locale: CliLocale): string {
  const en = locale === 'en'
  const t = (zh: string, english: string) => (en ? english : zh)
  const transportLabel = view.transport === 'windows-named-pipe'
    ? t('Windows 命名管道（零端口）', 'Windows named pipe (zero-port)')
    : t('Unix 域套接字（零端口）', 'Unix domain socket (zero-port)')

  const checkParts = [
    `${t('Node 24+', 'Node 24+')}: ${labelOf(view.checks.node, locale)}`,
    `${t('私有目录隔离', 'Private dir policy')}: ${labelOf(view.checks.privateDirPolicy, locale)}`,
    `${t('目录', 'Directory')}: ${labelOf(view.checks.dir, locale)}`,
    `SQLite: ${labelOf(view.checks.sqlite, locale)}`,
    `${t('配对', 'Pairing')}: ${labelOf(view.checks.pairing, locale)}`,
    `${t('授权', 'Grants')}: ${labelOf(view.checks.grants, locale)}`,
  ]
  if (view.checks.workspace !== undefined) {
    checkParts.push(`${t('工作目录', 'Workspace')}: ${labelOf(view.checks.workspace, locale)}`)
  }
  if (view.checks.acpCommand !== undefined) {
    checkParts.push(`${t('ACP 程序', 'ACP command')}: ${labelOf(view.checks.acpCommand, locale)}`)
  }

  const notChecked = labelOf('not_checked', locale)
  const peersText = !view.summary.peersChecked || view.summary.peers === null
    ? notChecked
    : (view.summary.peers.join(', ') || '-')
  const countText = (value: number | null) => (!view.summary.dbChecked || value === null ? notChecked : String(value))

  const lines = [
    title,
    `${t('模式  ', 'Mode       ')}${t('只读 · 离线（不打开端口、不新建库）', 'Read-only · offline (no ports opened, no database created)')}`,
    `${t('传输  ', 'Transport  ')}${transportLabel}`,
    `${t('检查  ', 'Checks     ')}${checkParts.join(' · ')}`,
    `${t('摘要  ', 'Summary    ')}${t('发现公告', 'Announcements')} ${peersText} · ${t('有效授权', 'Active grants')} ${countText(view.summary.activeGrants)} · ${t('待核销', 'Pending revocations')} ${countText(view.summary.pendingRevocations)} · ${t('待核实任务', 'Uncertain jobs')} ${countText(view.summary.uncertainEdges)}`,
  ]

  if (view.nextSteps.length > 0) {
    lines.push(t('下一步：', 'Next steps:'))
    view.nextSteps.forEach((step, index) => {
      lines.push(`  ${index + 1}. ${step}`)
    })
  }
  return lines.join('\n')
}
