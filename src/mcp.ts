import { McpServer, type CallToolResult } from '@modelcontextprotocol/server'
import { serveStdio, StdioServerTransport } from '@modelcontextprotocol/server/stdio'
import { z } from 'zod'
import { localizeCliText, type CliLocale } from './cli-i18n.ts'
import { assertCommand, assertNoHostReference } from './commands.ts'
import { diagnosticNextForCode } from './diagnostics.ts'
import type { HealthProbeError } from './health-report.ts'
import { TERMINAL as ENDED } from './liveness.ts'
import { BRIDGE_OUTDATED, DESKTOP_TEXT_MAX, FLASH_OUTDATED, MAX_BATCH, NEW_SESSION, TERMINAL, isValidPick, isValidRouteName, type Command, type Handle, type WaitAnyRunning, type WaitInfo, type WaitReason, type WaitingForUserKind } from './protocol.ts'
import { englishNotes } from './result-notes.ts'

declare const __HB_VERSION__: string

/** A sentence for people and assistants. Codes, field names and values are the same in both languages. */
type Said = readonly [zh: string, en: string]
type Say = (said: Said) => string
const TEXT_TOO_LONG: Said = [`任务文本超过 ${DESKTOP_TEXT_MAX} 字，本次未提交。请压缩，或拆成几个任务（每个用新的 requestId）再提交。`,
  `The task text is over ${DESKTOP_TEXT_MAX} characters, so nothing was submitted. Shorten it, or split it into several jobs (each with a new requestId).`]
const alias = z.string().min(2).max(48).regex(/^[a-z0-9][a-z0-9-]*[a-z0-9]$/)
const limit = z.int().min(1).max(100).optional()
const after = z.int().nonnegative().optional()
/** What one host wait may ask for (commands.ts and every shipped host cap it). */
const HOST_WAIT_MAX = 15_000
/** Default connector wait for terminal waits (single-id default/terminal and ids); fits a 60 s client tool timeout. */
const DEFAULT_WAIT = 55_000
/** The connector keeps waiting itself, so older hosts need no change. 55 s fits a 60 s client tool timeout. */
const WAIT_MAX = 600_000
const timeoutMs = z.int().min(0).max(WAIT_MAX).optional()

/** Where the plugin, the client and the diagnosis put their sentences. Answers, titles and task texts have other keys and pass as they are. */
const SENTENCES = new Set(['message', 'next', 'fullResultHint', 'changed'])

/** An older plugin words the advice on an ended job its own way; the error code says which of ours it is. */
function currentAdvice(job: Record<string, unknown>, activity: Record<string, unknown>) {
  const { state, error } = job
  // Nothing was sent when the owner took a queued job's session: the plugin's own words say so, in every version.
  const plain = typeof state === 'string' ? ENDED.get(state) : undefined
  if (plain === undefined || activity.message === plain || typeof error !== 'string' || state === 'cancelled' && error === 'OWNER_JOINED') return activity
  const message = diagnosticNextForCode(error)
  return message === undefined ? activity : { ...activity, message }
}

function jsonResult(value: unknown, isError: boolean, locale: CliLocale): CallToolResult {
  return {
    content: [{ type: 'text', text: JSON.stringify(value, function (this: Record<string, unknown>, key, item: unknown) {
      if (key === 'activity' && isFields(item)) return currentAdvice(this, item)
      return typeof item !== 'string' ? item : SENTENCES.has(key) ? localizeCliText(item, locale)
        : key === 'result' && locale === 'en' ? englishNotes(item) : item
    }) ?? 'null' }],
    ...(isError ? { isError: true } : {}),
  }
}

const ROUTE_SETUP: Said = ['线路的模型或订阅配置没有就绪，任务没有发出。请用户在 DSH 的 Smart Flash 设置中核对；处理好后用原 requestId 和相同文本重试。',
  'The model or subscription of the route is not set up, so the job was not sent. Ask the user to check it in the Smart Flash settings in DSH. Once fixed, retry with the original requestId and the same text.']
/** A lone string already has its English in cli-i18n.ts. */
const advice: Record<string, Said | string> = {
  DEVICE_DETACHED: ['这个对话主动断开过。重开 T3 对话就会自动连上，不用重新配对。',
    'This chat disconnected on purpose. Reopening the T3 chat reconnects automatically; no new pairing is needed.'],
  UNEXPECTED_PEER: ['连接对象和已记住的订阅通路不一致，未发出任务。请用户核对两端版本及授权。',
    'The peer does not match the remembered subscription link, so no job was sent. Ask the user to check the versions on both sides and the authorization.'],
  SUBSCRIPTION_UNAVAILABLE: ['DSH 里的 Smart Flash 没有启用，新任务不会发出。请用户在 DSH 插件页启用 Smart Flash，之后用原 requestId 和相同文本重试。查询已有任务不受影响。',
    'Smart Flash is not enabled in DSH, so new jobs are not sent. Ask the user to enable Smart Flash in DSH Plugins, then retry with the original requestId and the same text. Checking existing jobs still works.'],
  SUBSCRIPTION_RELOADED: ['Smart Flash 已重载，请按原任务号核对结果，不要重发。',
    'Smart Flash was reloaded. Check the result by the original job ID; do not resend.'],
  SESSION_NOT_READY: ['DSH 会话还没就绪，任务没有发出。先调用 bridge_health，按 diagnostics.next 处理，再用原 requestId 和相同文本重试。',
    'The DSH session is not ready, so the job was not sent. Call bridge_health, follow diagnostics.next, then retry with the original requestId and the same text.'],
  EFFORT_NOT_SUPPORTED: ['会话的推理强度不是 Low、High、Max 之一，任务没有发出。请用户在 DSH 模型菜单选回其中一档，之后用原 requestId 和相同文本重试。',
    'The reasoning effort of the session is not Low, High or Max, so the job was not sent. Ask the user to pick one of them in the DSH model menu, then retry with the original requestId and the same text.'],
  PERMISSION_BYPASS: ['会话的权限模式不允许接收任务，任务没有发出。请用户在 DSH 为这个会话选择「仅可查看」或「工作区内修改」，之后用原 requestId 和相同文本重试。',
    'The permission mode of the session does not allow jobs, so the job was not sent. Ask the user to set this session to "Read Only" or "Workspace Write" in DSH, then retry with the original requestId and the same text.'],
  PERMISSION_UNVERIFIED: ['DSH 没有报告会话的工具权限，任务没有发出。请用户在 DSH 打开该会话确认权限模式，之后用原 requestId 和相同文本重试。',
    'DSH did not report the tool permissions of the session, so the job was not sent. Ask the user to open the session in DSH and confirm its permission mode, then retry with the original requestId and the same text.'],
  BILLING_UNVERIFIED: '无法确认执行端的计费方式，任务没有发出。请用户在 ACP 宿主确认使用本地或订阅模式。',
  TOO_MANY_WAITS: ['这条连接已有多个长等待。请按原任务号查状态或事件，不要重新发单。',
    'This connection already has several long waits. Check status or events by the original job ID; do not send the job again.'],
  E_LINK_BUSY: ['连接忙，请稍后按原任务号查询。取消请求可单独提交。',
    'The connection is busy. Check again later by the original job ID. A cancel request can still be sent on its own.'],
  JOURNAL_BUSY: ['任务记录暂时被占用。稍后按原任务号查询，不要重发任务。',
    'The job journal is busy right now. Check again later by the original job ID; do not resend the job.'],
  JOURNAL_UNAVAILABLE: ['任务记录写不进去，这个任务没有发出。请用户检查磁盘空间和权限，再作为新任务提交。',
    'The job journal cannot be written, so this job was not sent. Ask the user to check disk space and permissions, then submit it as a new job.'],
  PAIR_EXPIRED: ['本次临时授权已到期。请用户在原 DSH 会话重新连接；之后先按原任务号查询，不要换 requestId 重发。',
    'This temporary authorization has expired. Ask the user to reconnect in the original DSH session. Afterwards check by the original job ID first; do not resend with a new requestId.'],
  PAIR_REQUIRED: ['尚未连接。请用户从 DSH 桥接面板复制完整连接名给你，再调用 bridge_pair，由用户在 DSH 确认。',
    'Not connected yet. Ask the user to copy the full connection name from the DSH Bridge panel and give it to you, then call bridge_pair; the user confirms it in DSH.'],
  ALREADY_PAIRING_OR_PAIRED: ['已有连接或待确认配对。先用 bridge_connection 查看，换会话前请断开。',
    'Already connected, or a pairing is waiting for confirmation. Check with bridge_connection first, and disconnect before switching sessions.'],
  SESSION_BUSY: ['会话正在进行另一轮对话，本次未提交。约 30 秒后用原 requestId 和相同文本重试；连续 3 次仍忙就停下，告诉用户。',
    'The session is in another turn, so nothing was submitted. Retry in about 30 s with the original requestId and the same text. If it is still busy after 3 tries in a row, stop and tell the user.'],
  ACTIVE_JOBS: ['独立通道仍有在途任务。请等它们结束后再切换目标。',
    'The independent channel still has jobs in progress. Wait for them to end before switching targets.'],
  SESSION_MUST_RECONCILE: ['本次未提交。这个会话有一笔旧任务结果不明。请用户在 DSH 核对旧任务，确认已停止后在桥接面板解除暂停。不要重发旧任务。解除后用本次原 requestId 和相同文本提交新任务。',
    'Nothing was submitted. An older job in this session has an unknown outcome. Ask the user to check that job in DSH and, once it is confirmed stopped, lift the pause in the Bridge panel. Do not resend the old job. After that, submit the new job with this same requestId and the same text.'],
  UNKNOWN_JOB: ['找不到这个任务，或它不属于当前连接的会话。请用 bridge_list 核对任务 id。',
    'Job not found, or it does not belong to the connected session. Check the job ID with bridge_list.'],
  ACTION_NOT_ALLOWED: ['DSH 只收普通文本，开头不能是 /，本次未提交。请改成普通文字，用原 requestId 再交。',
    'DSH only takes plain text that does not start with /, so nothing was submitted. Rewrite it as plain text and submit again with the original requestId.'],
  BOUND_SESSION_ONLY: ['这个 sessionId 不是当前连接能接着用的会话，本次未提交。要接着问，用 bridge_status 返回的 sessionId（不是任务 id）；找不到就用 sessionId:"new" 另开，把需要的上文写进 text。不要只去掉 sessionId：那会发进用户的主对话。',
    'This connection cannot continue that sessionId, so nothing was submitted. To follow up, use the sessionId returned by bridge_status (not the job ID). If you cannot find it, open a new session with sessionId:"new" and put the context it needs in text. Do not just drop sessionId: that would send the job into the main chat of the user.'],
  PARALLEL_OFF: ['这条连接现在不能另开会话（用户关了并行，或是临时配对），本次未提交。带 cwd 的，或要接着旧会话问的：保留原参数，请用户在 DSH 桥接面板打开「T3 可以同时派多笔」，再用原 requestId 重交；临时配对没有这个开关，要先请用户在「管理连接」里「记住这台电脑」并允许发单，再重开对话。其他新任务去掉 sessionId，按原 requestId 和相同文本逐个发到主会话。',
    'This connection cannot open another session right now (the user turned parallel jobs off, or this is a temporary pairing), so nothing was submitted. If the job has cwd or continues an older session, keep its arguments, ask the user to turn on "Allow T3 to run parallel tasks" in the DSH Bridge panel, then submit again with the original requestId. A temporary pairing has no such switch: first ask the user to choose "Remember this device" under "Manage connection", allow sending, and reopen the chat. For any other new job, drop sessionId and send it to the main session, one at a time, with the original requestId and the same text.'],
  FOLDERS_OFF: ['用户没有打开「T3 可以自己选文件夹」，本次未提交。请用户在 DSH 桥接面板的「连接与授权」里打开（只需一次），再用原 requestId 重交。不要自己去掉 cwd：那样会在主会话的文件夹里动手。',
    'The user has not turned on "Allow T3 to pick folders", so nothing was submitted. Ask the user to turn it on under "Connection & access" in the DSH Bridge panel (once is enough), then submit again with the original requestId. Do not drop cwd yourself: the work would then happen in the folder of the main session.'],
  FOLDER_NOT_FOUND: ['cwd 不是完整路径，或那个文件夹不存在、打不开，本次未提交。请核对后写完整路径（如 E:\\项目\\网站）。',
    'cwd is not a full path, or that folder does not exist or cannot be opened, so nothing was submitted. Check it and give the full path (such as E:\\projects\\site).'],
  FOLDER_NOT_ALLOWED: ['cwd 不能是整个硬盘、整个用户文件夹、临时文件夹本身、放设置的文件夹（如 .claude）、DSH 或系统文件夹、网络位置，本次未提交。请换成具体的项目文件夹。',
    'cwd cannot be a whole drive, the whole user folder, the temp folder itself, a settings folder (such as .claude), a DSH or system folder, or a network location, so nothing was submitted. Use a specific project folder.'],
  CWD_NEW_ONLY: ['cwd 只能和 sessionId:"new" 一起用。已有的会话一直在它原来的文件夹里；要换文件夹就另开新会话。',
    'cwd only works with sessionId:"new". An existing session stays in its original folder; to use another folder, open a new session.'],
  CWD_INVALID: ['cwd 要写文件夹的完整路径，1–1024 个字符，不能有换行、制表符这类控制字符。',
    'cwd must be the full path of a folder, 1–1024 characters, without control characters such as line breaks or tabs.'],
  WORKER_UNAVAILABLE: ['DSH 没建成工作会话，这笔没有发出。不要往主会话补发需要上文的活；用 sessionId:"new" 另开，把需要的上文写进 text，换一个新的 requestId。',
    'DSH could not create the work session, so this job was not sent. Do not send work that needs context to the main session instead. Open another session with sessionId:"new", put the context it needs in text, and use a new requestId.'],
  REMOTE_EXEC_HOST_UNSUPPORTED: ['DSH 正在远程主机上工作，桥接已拦下本地派单。请先向用户确认目标机器。只有要在本机运行时，才请用户在 DSH 切回本机，再提交。',
    'DSH is working on a remote host, so the bridge blocked this local job. Ask the user which machine it should run on. Submit only if that is this computer, after the user switches DSH back to it.'],
  WAIT_ANY_ONLY: ['ids 只能配 until:"any" 或 "all"，不能带 after。要看某一笔的进展，单独传 {id, after} 或 until:"event"。',
    'ids only works with until:"any" or "all", and without after. To see the progress of one job, pass {id, after} or until:"event" for it alone.'],
  UNKNOWN_SESSION: ['该会话不属于当前桥接或已关闭。请使用 bridge_status 返回的 sessionId，或省略 sessionId。',
    'That session does not belong to this bridge or is closed. Use the sessionId returned by bridge_status, or omit sessionId.'],
  SESSION_MISMATCH: ['返回的线路不属于指定的 sessionId，结果未采用。请先用 bridge_status 核对会话，再不带 pick 查询。',
    'The returned route does not belong to the given sessionId, so it was discarded. Check the session with bridge_status, then query again without pick.'],
  TOO_MANY_SUBSCRIBERS: ['同一任务的等待过多。请先结束多余的 bridge_wait，或用 bridge_status 查状态。',
    'Too many waits on the same job. End the extra bridge_wait calls first, or check with bridge_status.'],
  ROUTE_UNAVAILABLE: ['线路信息暂时读不到。请用 bridge_status 查看任务本身，稍后再查线路，不要因此重发任务。',
    'Route information cannot be read right now. Check the job itself with bridge_status and query the route later; do not resend the job because of this.'],
  ROUTE_REFUSED: ['线路切换被拒绝（线路名未登记、非订阅线路、不可用或会话正忙）。先不带 pick 调 bridge_route 看 subscriptionRoutes 里的可用订阅线路名，不要重发任务。',
    'The route change was refused (the name is not registered, it is not a subscription route, it is unavailable, or the session is busy). Call bridge_route without pick and use a name listed in subscriptionRoutes; do not resend the job.'],
  INVALID_ROUTE: ['线路名无效。先不带 pick 调 bridge_route 看 subscriptionRoutes 里的可用订阅线路名（支持 auto、go、ollama 或已登记的订阅线路名，不支持 official 和按量付费线路）。',
    'Invalid route name. Call bridge_route without pick and use a name listed in subscriptionRoutes (auto, go, ollama or a registered subscription route; official and pay-as-you-go routes are not supported).'],
  READ_ONLY: ['这条连接只能查看，这次操作没有执行。要发任务，先调 bridge_disconnect，再请用户在 DSH 重新配对并勾选「允许这个工具发送和取消任务」。',
    'This connection is read-only, so nothing was done. To send jobs, call bridge_disconnect, then ask the user to pair again in DSH and tick "Allow this tool to send and cancel tasks".'],
  E_LINK_TIMEOUT: ['连接未按时回复。用原任务编号核对状态；不要换 requestId 重发。',
    'The connection did not reply in time. Check the status by the original job ID; do not resend with a new requestId.'],
  E_LINK_REVOKED: ['授权已撤回。请用户在 DSH 重新配对；之后先按原任务号查询，不要换 requestId 重发。',
    'Authorization was revoked. Ask the user to pair again in DSH. Afterwards check by the original job ID first; do not resend with a new requestId.'],
  E_LINK_CLOSED: ['本地连接已断开。请用户在 DSH 重新配对；之后先按原任务号查询，不要换 requestId 重发。',
    'The local connection is closed. Ask the user to pair again in DSH. Afterwards check by the original job ID first; do not resend with a new requestId.'],
  BRIDGE_CLOSING: ['桥接正在关闭，本次未提交。请用户在 DSH 为该会话重新启用桥接，之后先按原任务号查询，不要换 requestId 重发。',
    'The bridge is shutting down, so nothing was submitted. Ask the user to enable the bridge again for that session in DSH. After that, check by the original job ID first; do not resend with a new requestId.'],
  E_LINK_UNAVAILABLE: ['连不上 DSH：DSH Desktop 可能没开，或会话停用了桥接。请用户打开 DSH 并在会话的桥接面板启用连接，然后调用 bridge_health；在此之前不要重发任务。',
    'Cannot reach DSH: DSH Desktop may be closed, or the bridge is disabled for the session. Ask the user to open DSH and enable the connection in the Bridge panel of the session, then call bridge_health. Do not resend the job before that.'],
  conflict: ['这个 requestId 已用于另一段文本、另一个文件夹或另一个会话，本次未提交。若是新任务，换一个新的 requestId 再提交；若在重试原任务，用 bridge_list({requestId}) 找回原任务，不要改文本。',
    'This requestId was already used for a different text, folder or session, so nothing was submitted. For a new job, submit with a new requestId. To retry the original job, find it with bridge_list({requestId}) and do not change the text.'],
  REQUEST_USED_ELSEWHERE: ['这个请求号在本机另一个会话里用过，本次没有提交。如果是重试，请用户到原来的会话核对结果，不要再提交；如果是全新的任务，换一个新的请求号。',
    'This requestId was already used in another session on this computer, so nothing was submitted. If this is a retry, ask the user to check the result in that session and do not submit again. If it is a brand-new job, use a new requestId.'],
  TEXT_TOO_LONG: TEXT_TOO_LONG,
  // Refusals before anything was sent (route, meter and subscription checks).
  QUEUE_FULL: ['队列已满，这笔没收下（不占号）。等已有任务结束后，用原 requestId 和相同文本再交。',
    'The queue is full, so this job was not accepted (its requestId is still unused). When existing jobs end, submit again with the original requestId and the same text.'],
  INSUFFICIENT_INCLUDED_ALLOWANCE: ['订阅内含额度不足，任务没有发出。请用户等额度窗口恢复，或在 DSH 改选其他线路；之后用原 requestId 和相同文本重试。',
    'Not enough included quota is left in the subscription, so the job was not sent. Ask the user to wait for the quota window to reset or pick another route in DSH, then retry with the original requestId and the same text.'],
  SUBSCRIPTION_EXHAUSTED: ['订阅额度已用完，任务没有发出。请用户等额度恢复，或在 DSH 换用其他订阅；之后用原 requestId 和相同文本重试。',
    'Subscription quota is used up, so the job was not sent. Ask the user to wait for it to reset or switch to another subscription in DSH, then retry with the original requestId and the same text.'],
  SUBSCRIPTION_NOT_CONFIGURED: ['还没接入订阅账号，任务没有发出。请用户先到 DSH「设置 → 模型」添加；之后用原 requestId 和相同文本重试。',
    'No subscription account is set up, so the job was not sent. Ask the user to add one in DSH under "Settings → Models", then retry with the original requestId and the same text.'],
  BRIDGE_OUTDATED: [BRIDGE_OUTDATED + '本次未提交，升级后用原 requestId 和相同文本重试。',
    localizeCliText(BRIDGE_OUTDATED, 'en') + ' Nothing was submitted. After the update, retry with the original requestId and the same text.'],
  QUOTA_CHECK_FAILED: ['这次没能向 DSH 里的 Bridge 确认任务只用订阅额度，本次未提交。请稍后用同一个 requestId 和相同文本再试。',
    'Could not confirm with Bridge in DSH this time that jobs use subscription quota only, so nothing was submitted. Retry later with the same requestId and the same text.'],
  SMART_FLASH_OUTDATED: [FLASH_OUTDATED + '任务没有发出，处理好后用原 requestId 和相同文本重试。',
    localizeCliText(FLASH_OUTDATED, 'en') + ' This job was not sent. After the update or restart, retry with the original requestId and the same text.'],
  SMART_FLASH_LIVE_NO_ROUTE: ['Smart Flash 当前没有可用线路，任务没有发出。请用户在 DSH 查看 Smart Flash 的线路状态；恢复后用原 requestId 和相同文本重试。',
    'Smart Flash has no available route right now, so the job was not sent. Ask the user to check the Smart Flash route status in DSH. Once it recovers, retry with the original requestId and the same text.'],
  METER_UNAVAILABLE: ['暂时读不到订阅用量，任务没有发出。约 1 分钟后用原 requestId 和相同文本重试；连续 3 次失败就告诉用户。',
    'Subscription usage cannot be read right now, so the job was not sent. Retry in about 1 minute with the original requestId and the same text; after 3 failures in a row, tell the user.'],
  MODEL_NOT_CONFIGURED: ROUTE_SETUP,
  FLASH_1214_NOT_CONFIRMED: ROUTE_SETUP,
  NOT_CONFIGURED: ROUTE_SETUP,
  INCLUDED_USAGE_UNKNOWN: ROUTE_SETUP,
  PROVIDER_CHANGED: ROUTE_SETUP,
  INVALID_PROVIDER_BINDING: ROUTE_SETUP,
  UNAPPROVED_PROVIDER_TARGET: ROUTE_SETUP,
  // The task ran; the answer is in the DSH conversation, not here.
  OWNER_JOINED: ['任务已执行，但用户中途在 DSH 加了话，后面的回答没有转回来。不要重发；请用户到 DSH 对话里看结果。',
    'The job ran, but the user added a message in DSH partway, so the later reply was not passed back. Do not resend; ask the user to read the result in the DSH chat.'],
  EMPTY_ANSWER: ['任务已执行，但没有给出正文。不要重发；请用户到 DSH 对话里核对回答。',
    'The job ran but gave no answer text. Do not resend; ask the user to check the reply in the DSH chat.'],
  // status / cancel addressing (assertCommand rules; the error itself stays BAD_COMMAND).
  ID_OR_IDS: [`请只传 id（单个任务，原用法）或 ids（1–${MAX_BATCH} 个任务编号）其中之一。`,
    `Pass exactly one of id (a single job) and ids (1–${MAX_BATCH} job IDs).`],
  BATCH_SIZE: [`ids 需要 1–${MAX_BATCH} 个任务编号。超过 ${MAX_BATCH} 个请分批调用；只有一个时可直接传 id。`,
    `ids takes 1–${MAX_BATCH} job IDs. Split more than ${MAX_BATCH} into several calls; a single job can go in id.`],
  BATCH_BAD_ID: ['ids 中有无效的任务编号。请使用 bridge_submit 或 bridge_list 返回的 id 原样重试。',
    'ids contains an invalid job ID. Retry with each id exactly as bridge_submit or bridge_list returned it.'],
  BATCH_DUPLICATE: ['ids 中有重复的任务编号。去掉重复项后重试，每个任务只列一次。',
    'ids contains duplicate job IDs. Remove the duplicates and retry; list each job once.'],
  TRACE_SINGLE_ONLY: ['trace 只能与单个 id 一起使用。批量查询请去掉 trace；需要时间线时对该任务单独调用 bridge_status。',
    'trace only works with a single id. Drop trace for a batch; for a timeline, call bridge_status for that job alone.'],
  // A batch entry that failed for another reason than UNKNOWN_JOB.
  ITEM_FAILED: ['这一项没有得到确认的结果，批内其他项不受影响。先用 bridge_status 查原任务；仍需取消时按原 id 单项重试。不要换 requestId 重发。',
    'This item has no confirmed result; the others in the batch are not affected. Check the original job with bridge_status first. If it still needs cancelling, retry that one by its original id. Do not resend with a new requestId.'],
}

/** The same code asks another next step of these tools. */
const adviceFor: Record<string, Record<string, Said>> = {
  bridge_submit: {
    OWNER_JOINED: ['用户已经在这个会话里接手，本次未提交。请用 sessionId:"new" 另开一个工作会话，把需要的上文写进 text。',
      'The user has taken over this session, so nothing was submitted. Open another work session with sessionId:"new" and put the context it needs in text.'],
    JOURNAL_BUSY: ['记录正忙，此次提交未登记。稍后使用原 requestId 和相同输入重试，不要更换编号。',
      'The journal is busy and this submission was not recorded. Retry later with the original requestId and the same input; do not change the ID.'],
    NOT_SIMULATION_ROUTE: ['当前模型不在桥接许可范围内，任务没有发出。请用户在 DSH 模型菜单选回允许的模型，之后用原 requestId 和相同文本重试。',
      'The bridge may not use the current model, so the job was not sent. Ask the user to switch back to an allowed model in the DSH model menu, then retry with the original requestId and the same text.'],
    SIMULATION_UNVERIFIED: ['未能核实当前模型线路，任务没有发出。请用户在 DSH 确认对应插件已加载，之后用原 requestId 和相同文本重试。',
      'The current model route could not be verified, so the job was not sent. Ask the user to confirm in DSH that its plugin is loaded, then retry with the original requestId and the same text.'],
    SESSION_NOT_LIVE: ['目标会话未在运行，任务没有发出。请用户在 DSH 打开该会话，之后用原 requestId 和相同文本重试。',
      'The target session is not running, so the job was not sent. Ask the user to open it in DSH, then retry with the original requestId and the same text.'],
    NOT_ROOT_SESSION: ['桥接仅支持普通根会话（子代理会话不可用），任务没有发出。请用户在 DSH 切回普通根会话并重新连接。',
      'The bridge only works in an ordinary root session, not in a subagent session, so the job was not sent. Ask the user to switch back to an ordinary root session in DSH and reconnect.'],
    NOT_ORDINARY_SESSION: ['当前会话类型不支持桥接，任务没有发出。请用户在 DSH 切回普通根会话并重新连接。',
      'This type of session does not support the bridge, so the job was not sent. Ask the user to switch back to an ordinary root session in DSH and reconnect.'],
    SECURITY_DISABLED: ['宿主缺少桥接所需的安全接口，任务没有发出。请用户检查 DSH 版本与插件状态。',
      'The host lacks a security API the bridge needs, so the job was not sent. Ask the user to check the DSH version and the plugin status.'],
    BRIDGE_STOPPED: ['Bridge 已停止，本次未提交。请用户重启 Bridge，之后先用 bridge_health 核对，再用原 requestId 和相同文本重试。',
      'Bridge has stopped, so nothing was submitted. Ask the user to restart Bridge, check with bridge_health first, then retry with the original requestId and the same text.'],
    NOT_ENABLED: ['该会话尚未启用桥接，任务没有发出。请用户在 DSH「桥接」面板启用后再用原 requestId 和相同文本重试。',
      'The bridge is not enabled for this session, so the job was not sent. Ask the user to enable it in the DSH "Bridge" panel, then retry with the original requestId and the same text.'],
  },
  bridge_cancel: {
    JOURNAL_BUSY: ['记录正忙，未受理取消。请先按原任务号查询；仍在运行或排队时，可按同一编号重试取消。',
      'The journal is busy and the cancel request was not accepted. Check by the original job ID first; if it is still running or queued, retry the cancel with the same ID.'],
  },
  bridge_route: {
    SESSION_BUSY: ['主会话正忙，线路没有改。等这一轮结束，再调一次 bridge_route。',
      'The main session is busy, so the route was not changed. When this turn ends, call bridge_route once more.'],
    BOUND_SESSION_ONLY: ['改线路不用带 sessionId：它总是改主会话的线路。去掉 sessionId 再调一次。',
      'Changing the route takes no sessionId: it always changes the route of the main session. Call again without sessionId.'],
  },
}
/** The connector pairs with plugins from 0.5.0 on; an older one refuses calls that are valid here. */
const PLUGIN_TOO_OLD: Said = ['DSH 里的 Bridge 不支持这个用法，本次没有执行，多半是插件太旧。请用户升级 DSH 里的 Bridge 插件，之后按原参数重试；不要自己去掉参数，也不要重发已有任务。',
  'Bridge in DSH does not support this usage, so nothing was done; the plugin is probably too old. Ask the user to update the Bridge plugin in DSH, then retry with the same arguments. Do not drop arguments yourself, and do not resend existing jobs.']
/** Plugins up to 0.2.15 refuse a read-only link with the same code as a slash command. */
const SUBMIT_REFUSED: Said = ['DSH 里的 Bridge 没有接受这次提交，本次没有执行。请用户先在桥接面板看这条连接是否允许发送任务；已经允许，就是插件太旧，请用户升级，之后按原参数重试。',
  'Bridge in DSH did not accept this submission, so nothing was done. Ask the user to check in the Bridge panel whether this connection may send jobs. If it already may, the plugin is too old: ask the user to update it, then retry with the same arguments.']
const FIND_SUBMISSION: Said = ['无任务号先 bridge_list({requestId})；返回 [] 只代表当前会话没有登记。没换过会话也没重新配对，可用同一 requestId 和相同文本再提交一次（同号不重复执行）；否则勿重提，请用户到原会话核对。不要换新 requestId。',
  'Without a job ID, call bridge_list({requestId}) first. [] only means the current session has no record. If you have neither changed sessions nor paired again, submit once more with the same requestId and the same text (the same ID never runs twice). Otherwise do not submit again; ask the user to check in the original session. Do not use a new requestId.']
const FAILED: Said = ['调用失败。先调用 bridge_health，按 diagnostics.next 处理；不要重发任务。',
  'The call failed. Call bridge_health first and follow diagnostics.next; do not resend the job.']
const HEALTH_FAILED: Said = ['健康检查失败。请用户确认 DSH Desktop 已打开、会话已启用桥接，再调用 bridge_health；不要重发任务。',
  'The health check failed. Ask the user to confirm that DSH Desktop is open and the bridge is enabled for the session, then call bridge_health again; do not resend any job.']
/** A bare error code (SESSION_BUSY, TIMEOUT, FLASH_1214_NOT_CONFIRMED); digits only beside an underscore, so a key-like token never passes. */
const bareCode = (k: unknown): k is string => typeof k === 'string' && k.length <= 48
  && /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)*$/.test(k) && (k.includes('_') || !/\d/.test(k))
const JOB_REF = /^job:([A-Za-z0-9_.:-]{1,60})$/
const SAFE_JOB_ID = /^[A-Za-z0-9_.:-]{1,60}$/
const SECRET_PREFIX = /^(?:sk|pk|rk|gh[pousr]|github_pat|glpat|xox|AKIA|eyJ)/i
function reconcileJobId(e: { code?: string; remoteCode?: string; jobId?: string } | null): string | undefined {
  for (const raw of [e?.remoteCode, e?.code]) {
    if (typeof raw !== 'string') continue
    const match = JOB_REF.exec(raw)
    if (match && !SECRET_PREFIX.test(match[1]!)) return match[1]
  }
  return typeof e?.jobId === 'string' && SAFE_JOB_ID.test(e.jobId) && !SECRET_PREFIX.test(e.jobId) ? e.jobId : undefined
}
const SUBMIT_LOOKUP_REASONS = new Set(['E_LINK_TIMEOUT', 'E_LINK_CLOSED', 'E_LINK_DISCONNECTED', 'LINK_LOST',
  'E_LINK_BUSY', 'E_LINK_REVOKED', 'SUBSCRIPTION_RELOADED'])

type Fields = Readonly<Record<string, unknown>>
const isFields = (value: unknown): value is Fields => value !== null && typeof value === 'object' && !Array.isArray(value)

/** Each failed entry of a batch reply (or of a wait on several jobs) also carries its advice; entries and their order are kept. */
function annotate(value: unknown, tipOf: (code: string) => string | undefined): unknown {
  if (isFields(value) && Array.isArray(value.errors)) {
    return { ...value, errors: value.errors.map(item => {
      const tip = isFields(item) && typeof item.error === 'string' ? tipOf(item.error) : undefined
      return tip !== undefined ? { ...item, message: tip } : item
    }) }
  }
  if (!isFields(value) || !Array.isArray(value.items)) return value
  return {
    ...value,
    items: value.items.map(item => {
      const tip = isFields(item) && item.ok === false && typeof item.error === 'string' ? tipOf(item.error) : undefined
      return tip !== undefined ? { ...item, message: tip } : item
    }),
  }
}

type DesktopTools = {
  /** The language of everything people and assistants read here. Default: Chinese. */
  locale?: CliLocale
  healthError?: (cause: unknown) => HealthProbeError | undefined
  remembered?: Readonly<Record<'manualPair' | 'required' | 'readOnly' | 'unreachable' | 'notSent', string>> & {
    readonly hostFull?: string
    readonly hostFullNotSent?: string
  }
}

type WaitContext = {
  say: Say
  signal?: AbortSignal
  progressToken?: string | number
  notify?: (notification: { method: string; params?: Record<string, unknown> }) => Promise<void>
}
function waitContext(extra: unknown, say: Say): WaitContext {
  const req = isFields(extra) && isFields(extra.mcpReq) ? extra.mcpReq : undefined
  const meta = req && isFields(req._meta) ? req._meta : undefined
  const token = meta?.progressToken
  return {
    say,
    signal: req?.signal instanceof AbortSignal ? req.signal : undefined,
    progressToken: typeof token === 'string' || typeof token === 'number' ? token : undefined,
    notify: typeof req?.notify === 'function' ? req.notify as WaitContext['notify'] : undefined,
  }
}

type McpWaitCommand = Extract<Command, { kind: 'wait' }> | {
  kind: 'wait'; ids: readonly string[]; id?: never; after?: never; timeoutMs?: number; until: 'all'
}

/** A finished job that needs T3 or the user to step in immediately (uncertain/reconcile or owner took over). */
function needsAttention(job: unknown): boolean {
  if (!isFields(job)) return false
  if (job.state === 'uncertain') return job.reviewed !== true
  if (job.error === 'OWNER_JOINED') return true
  return isFields(job.activity) && typeof job.activity.action === 'string' && job.activity.action !== 'none'
}

const WAIT_PROGRESS_LABELS: ReadonlyArray<readonly [string, Said]> = [
  ['rate_limited', ['限流中', 'rate limited']],
  ['quota_reset', ['等额度恢复', 'waiting for the quota to reset']],
  ['capacity', ['等订阅空闲', 'waiting for a free subscription slot']],
  ['quota_check', ['查额度中', 'checking the quota']],
  ['session_busy', ['等会话空闲', 'waiting for the session to be idle']],
  ['worker_slot', ['排队等名额', 'queued for a slot']],
]
const WAIT_REASONS = new Set(WAIT_PROGRESS_LABELS.map(([code]) => code))
const WAITING_FOR_USER_KINDS: ReadonlySet<string> = new Set(['approval', 'question', 'other'])
function safeWaitingForUser(raw: unknown): WaitingForUserKind | undefined {
  return typeof raw === 'string' && WAITING_FOR_USER_KINDS.has(raw) ? raw as WaitingForUserKind : undefined
}
function waitProgressDetail(running: readonly unknown[], say: Say): string {
  const seen = new Set<string>()
  let minPos: number | undefined
  let hasCancelling = false
  let hasPlainQueued = false
  let userWait: WaitingForUserKind | undefined
  let userWaitNoClient = false
  for (const item of running) {
    if (!isFields(item)) continue
    const wfu = safeWaitingForUser(Object.hasOwn(item, 'waitingForUser') ? item.waitingForUser : undefined)
    if (wfu !== undefined) {
      if (userWait === undefined || wfu === 'approval' || (wfu === 'question' && userWait === 'other')) userWait = wfu
      if (Object.hasOwn(item, 'waitingNoClient') && item.waitingNoClient === true) userWaitNoClient = true
    }
    const reason = isFields(item.waiting) && typeof item.waiting.reason === 'string' && WAIT_REASONS.has(item.waiting.reason)
      ? item.waiting.reason : undefined
    if (reason !== undefined) seen.add(reason)
    if (item.state === 'cancelling') hasCancelling = true
    else if (item.state === 'queued' && reason === undefined) hasPlainQueued = true
    if (typeof item.position === 'number' && Number.isSafeInteger(item.position) && item.position >= 1) {
      minPos = minPos === undefined ? item.position : Math.min(minPos, item.position)
    }
  }
  const parts: string[] = []
  if (userWait !== undefined) {
    if (userWaitNoClient) parts.push(say(['等待确认（当前无前端窗口）', 'waiting for confirmation, no DSH window open']))
    else if (userWait === 'approval') parts.push(say(['等用户审批', 'waiting for the user to approve']))
    else if (userWait === 'question') parts.push(say(['等用户回答', 'waiting for the user to answer']))
    else parts.push(say(['等用户确认', 'waiting for the user to confirm']))
  }
  for (const [code, label] of WAIT_PROGRESS_LABELS) {
    if (seen.has(code)) parts.push(say(label))
  }
  if (hasPlainQueued && !seen.has('worker_slot') && !seen.has('session_busy')) parts.push(say(['排队中', 'queued']))
  if (hasCancelling) parts.push(say(['正在取消', 'cancelling']))
  if (minPos !== undefined) parts.push(say([`排第 ${minPos}`, `position ${minPos}`]))
  return parts.length ? say([`（${parts.join('、')}）`, ` (${parts.join(', ')})`]) : ''
}

const WAIT_ROUTE_SECRET_WORD = /^(?:bearer|token|secret|password)/i
function safeWaiting(raw: unknown): WaitInfo | undefined {
  if (!isFields(raw)) return undefined
  const reason = Object.hasOwn(raw, 'reason') ? raw.reason : undefined
  const since = Object.hasOwn(raw, 'since') ? raw.since : undefined
  const until = Object.hasOwn(raw, 'until') ? raw.until : undefined
  const route = Object.hasOwn(raw, 'route') ? raw.route : undefined
  if (typeof reason !== 'string' || !WAIT_REASONS.has(reason)) return undefined
  if (typeof since !== 'number' || !Number.isSafeInteger(since) || since <= 0) return undefined
  const out: WaitInfo = { reason: reason as WaitReason, since }
  if (reason !== 'session_busy' && reason !== 'worker_slot' && isValidRouteName(route) && !WAIT_ROUTE_SECRET_WORD.test(route)) {
    out.route = route
  }
  if (typeof until === 'number' && Number.isSafeInteger(until) && until >= since) out.until = until
  return out
}
/** Compact non-terminal shape for single-id terminal waits, matching `running` entries of multi-id waits. */
function runningJob(fallbackId: string, job: Fields): WaitAnyRunning {
  const entry: WaitAnyRunning = { id: typeof job.id === 'string' ? job.id : fallbackId, state: String(job.state) }
  const waiting = safeWaiting(Object.hasOwn(job, 'waiting') ? job.waiting : undefined)
  if (waiting) entry.waiting = waiting
  const waitingForUser = safeWaitingForUser(Object.hasOwn(job, 'waitingForUser') ? job.waitingForUser : undefined)
  if (waitingForUser) {
    entry.waitingForUser = waitingForUser
    if (Object.hasOwn(job, 'waitingNoClient') && job.waitingNoClient === true) entry.waitingNoClient = true
  }
  const position = Object.hasOwn(job, 'position') ? job.position : undefined
  if (typeof position === 'number' && Number.isSafeInteger(position) && position >= 1) entry.position = position
  const ahead = Object.hasOwn(job, 'ahead') ? job.ahead : undefined
  if (typeof ahead === 'number' && Number.isSafeInteger(ahead) && ahead >= 0) entry.ahead = ahead
  return entry
}

/** One host wait. It only reads, so when a busy DSH answers too late the same question is asked again while the
 * caller's time lasts; the jobs run on meanwhile. Any other failure, and one that came back early, is passed on. */
async function askWait(handle: Handle, command: Command & { kind: 'wait' }, end: number, signal?: AbortSignal,
  hasDone = false): Promise<unknown> {
  for (let ask = command; ;) {
    const started = Date.now()
    try { return await handle(ask) } catch (error) {
      const late = isFields(error) && error.code === 'E_LINK_TIMEOUT' && error.reason !== 'pair-timeout'
        && Date.now() - started >= (ask.timeoutMs ?? HOST_WAIT_MAX)
      const left = end - Date.now()
      if (!late || signal?.aborted) throw error
      if (left <= 0) {
        if (!hasDone || !ask.ids) throw error
        // The last running snapshot is stale. Let the all loop merge these ids with confirmed results.
        return { done: [], running: [], errors: ask.ids.map(id => ({
          id, error: 'WAIT_UNCONFIRMED', message: '等待超时，任务状态尚未确认。请按原任务号继续用 bridge_wait 查询，不要重发任务。',
        })) }
      }
      ask = { ...ask, timeoutMs: Math.min(HOST_WAIT_MAX, left) }
    }
  }
}

/** bridge_wait: ordinary host waits of at most 15 s, each from the last cursor, until `until` is met,
 * timeoutMs is spent or the call is cancelled; a progress notification follows each round when the caller
 * asked for progress. Single-id calls without `until` or `after` default to `terminal`, and all terminal/ids
 * waits share one 55 s default. A single terminal wait that ends before the job does answers only `{job}`, cut down to
 * the `ids` running entry (scripts read `job.state`); terminal replies keep the full `{job, events:[], cursor}`. Progress waits (`after`
 * or `until:"event"`) within 15 s stay the old single host call. */
async function waitOn(handle: Handle, first: McpWaitCommand, ctx: WaitContext): Promise<unknown> {
  const { say } = ctx
  const many = first.ids !== undefined
  const all = many && first.until === 'all'
  const terminal = first.until === 'terminal' || (!many && first.until === undefined && first.after === undefined)
  const budget = first.timeoutMs ?? (many || terminal ? DEFAULT_WAIT : HOST_WAIT_MAX)
  if (!terminal && !many && budget <= HOST_WAIT_MAX) {
    const page = await handle(first as Command)
    // An immediate event read must not repeat a completed answer on every page.
    if (budget === 0 && isFields(page) && isFields(page.job) && 'result' in page.job) {
      const { result: _, ...job } = page.job
      return { ...page, job: { ...job, resultOmitted: true } }
    }
    return page
  }
  const since = Date.now(), end = since + budget

  if (all) {
    const order = first.ids
    const doneById = new Map<string, unknown>()
    const errById = new Map<string, unknown>()
    let pending = [...order]
    let running: unknown[] = []
    for (let round = 1; ; round++) {
      const left = Math.max(0, end - Date.now()), started = Date.now(), wait = Math.min(HOST_WAIT_MAX, left)
      // Always speak `until:"any"` to the host so older plugins and hosts need zero changes.
      const reply = await askWait(handle, { kind: 'wait', ids: pending, until: 'any', timeoutMs: wait }, end, ctx.signal, doneById.size > 0)
      ctx.signal?.throwIfAborted()
      if (!isFields(reply) || !Array.isArray(reply.running)) return reply
      let attention = false
      let gained = false
      if (Array.isArray(reply.done)) {
        for (const item of reply.done) {
          if (isFields(item) && typeof item.id === 'string') {
            doneById.set(item.id, item)
            gained = true
            if (needsAttention(item)) attention = true
          }
        }
      }
      if (Array.isArray(reply.errors)) {
        for (const item of reply.errors) {
          if (isFields(item) && typeof item.id === 'string') {
            errById.set(item.id, item)
            gained = true
            attention = true
          }
        }
      }
      running = reply.running
      pending = running.map(r => isFields(r) && typeof r.id === 'string' ? r.id : '').filter(Boolean)
      const remaining = end - Date.now()
      const idle = !gained && Date.now() - started < wait - 100
      if (pending.length === 0 || attention || reply.interactionChanged === true || remaining <= 0 || idle) {
        const done = order.filter(k => doneById.has(k)).map(k => doneById.get(k))
        const errors = order.filter(k => errById.has(k)).map(k => errById.get(k))
        return errors.length ? { done, running, errors } : { done, running }
      }
      if (ctx.progressToken !== undefined) {
        const label: Said = [...doneById.values()].every(job => isFields(job) && job.state === 'completed') ? ['已完成', 'completed'] : ['已结束', 'ended']
        const waited = Math.round((Date.now() - since) / 1000)
        await ctx.notify?.({ method: 'notifications/progress', params: { progressToken: ctx.progressToken, progress: round,
          message: say([`${label[0]} ${doneById.size}/${order.length} 笔，已等 ${waited} 秒`, `${doneById.size}/${order.length} jobs ${label[1]}, waited ${waited} s`]) + waitProgressDetail(running, say) } })?.catch(() => {})
      }
    }
  }

  const base = terminal && first.until === undefined ? { ...first, until: 'terminal' as const } : first
  let after = first.after
  for (let round = 1; ; round++) {
    const left = Math.max(0, end - Date.now()), started = Date.now(), wait = Math.min(HOST_WAIT_MAX, left)
    // Round 1 keeps caller's original command when no extra cap is needed (preserves old-host wire shape); later rounds resume from cursor.
    const passthrough = round === 1 && (first.timeoutMs === undefined || budget <= HOST_WAIT_MAX)
    const reply = await askWait(handle, (passthrough ? base : { ...base, ...(after === undefined ? {} : { after }), timeoutMs: wait }) as Command & { kind: 'wait' }, end, ctx.signal)
    if (many) {
      const met = isFields(reply) && (reply.interactionChanged === true ||
        [reply.done, reply.errors].some(list => Array.isArray(list) && list.length > 0))
      const idle = !met && Date.now() - started < wait - 100
      if (!isFields(reply) || !Array.isArray(reply.running) || met || left <= HOST_WAIT_MAX || end - Date.now() <= 0 || idle || ctx.signal?.aborted) return reply
      if (ctx.progressToken !== undefined) {
        const waited = Math.round((Date.now() - since) / 1000)
        await ctx.notify?.({ method: 'notifications/progress', params: { progressToken: ctx.progressToken, progress: round,
          message: say([`还没有任务结束，已等 ${waited} 秒`, `No job has ended yet, waited ${waited} s`]) + waitProgressDetail(reply.running, say) } })?.catch(() => {})
      }
      continue
    }
    if (!isFields(reply) || !isFields(reply.job)) return reply
    const job = reply.job
    const cursor = typeof reply.cursor === 'number' ? reply.cursor : after ?? 0
    const ended = TERMINAL.has(String(job.state))
    const news = Array.isArray(reply.events) && reply.events.length > 0
    // A resumed task may have no prompt left and prior events still on this page.
    const met = ended || reply.interactionChanged === true || !terminal && news
    const progressed = news && (after === undefined || cursor > after)
    // Back early with nothing new (a stopping host, a lost link): hand back instead of spinning.
    const idle = !met && !progressed && Date.now() - started < wait - 100
    if (met || left <= HOST_WAIT_MAX || end - Date.now() <= 0 || idle || ctx.signal?.aborted) {
      return terminal ? (ended ? { job, events: [], cursor } : { job: runningJob(first.id!, job) }) : reply
    }
    after = cursor
    if (ctx.progressToken !== undefined) {
      const waited = Math.round((Date.now() - since) / 1000)
      await ctx.notify?.({ method: 'notifications/progress', params: { progressToken: ctx.progressToken, progress: round,
        message: say([`任务还没结束，已等 ${waited} 秒`, `The job has not ended yet, waited ${waited} s`]) + waitProgressDetail([job], say) } })?.catch(() => {})
    }
  }
}

/** One server per transport; exported so tests can drive it over an in-memory pair. */
export function createServer(handle: Handle, desktopOnly=false, desktop: DesktopTools = {}): McpServer {
  const { remembered, locale = 'zh' } = desktop
  const say: Say = ([zh, en]) => locale === 'en' ? en : zh
  /** A Chinese sentence whose English is in cli-i18n.ts. */
  const known = (text: string) => localizeCliText(text, locale)
  const join = (...sentences: string[]) => sentences.join(locale === 'en' ? ' ' : '')
  const tip = (code: string, name = ''): string | undefined => {
    const own = adviceFor[name]?.[code] ?? (Object.hasOwn(advice, code) ? advice[code] : diagnosticNextForCode(code))
    return typeof own === 'string' ? known(own) : own && say(own)
  }
  const id = z.string().min(1).max(100).regex(/^[\w.:-]+$/, say(['编号只能用字母、数字和 _ . : -，最长 100 位。', 'IDs may only use letters, digits and _ . : -, up to 100 characters.']))
  // Published as maxLength in the schema and enforced by assertCommand before Handle, so over-limit calls get JSON TEXT_TOO_LONG.
  const text = z.string().min(1)
    .regex(/\S/, say(['请输入非空白的任务文本。', 'The task text must not be blank.']))
    .regex(/^[^\0]*$/, say(['任务文本不能包含空字符。', 'The task text must not contain NUL characters.']))
    .meta({ maxLength: DESKTOP_TEXT_MAX })
  // The batch bounds are published in the schema and enforced by assertCommand, which names
  // the broken rule, so a caller gets a reason code and advice instead of a bare schema error.
  const ids = z.array(id).meta({ minItems: 1, maxItems: MAX_BATCH, uniqueItems: true })
  const strict = <S extends z.ZodRawShape>(shape: S) => z.strictObject(shape, {
    error: issue => issue.code === 'unrecognized_keys' ? say(['不接受未声明的字段。', 'Undeclared fields are not accepted.']) : undefined,
  })
  const server = new McpServer({ name: desktopOnly?'dsh-bridge':'harness-bridge',
    version: desktopOnly?(typeof __HB_VERSION__==='string'?__HB_VERSION__:'0.2.16'):'0.1.0-sim.2' })

  /** `addressed`: status and cancel, whose id/ids rules are checked here, before Handle. */
  function register<Args>(
    name: `bridge_${Command['kind']}`,
    description: string,
    inputSchema: z.ZodType<Args>,
    toCommand: (args: Args) => Command | McpWaitCommand,
    addressed = false,
  ) {
    server.registerTool(name, { description, inputSchema }, async (args, extra) => {
      const batch = (addressed || name === 'bridge_wait') && isFields(args) && args.ids !== undefined
      let checked = false
      try {
        const command = toCommand(args)
        if (addressed || name === 'bridge_submit' || name === 'bridge_list') assertCommand(command)
        if (desktopOnly && command.kind === 'submit') assertNoHostReference(command.text)
        // The connector itself waits past one host wait and implements until:"all" over host until:"any".
        if (command.kind === 'wait') {
          assertCommand({ ...command, ...(command.until === 'all' ? { until: 'any' } : {}), timeoutMs: undefined })
        }
        checked = true
        const value = command.kind === 'wait' ? await waitOn(handle, command, waitContext(extra, say)) : await handle(command)
        return jsonResult(batch ? annotate(value, code => tip(code, name)) : value, false, locale)
      } catch (cause) {
        // Handler exceptions can contain task text, credentials or local paths.
        const healthError = name === 'bridge_health' ? desktop.healthError?.(cause) : undefined
        const e = (healthError ? healthError.cause : cause) as {code?:string;remoteCode?:string;message?:string;reason?:string;jobId?:string} | null
        const codes = e?.code==='DEVICE_DETACHED'?[e.code]
          : e?.code==='E_LINK_BUSY'&&e?.message==='TOO_MANY_WAITS'?[e.message, e.code]
          : [e?.remoteCode, e?.code==='E_LINK_REMOTE'?undefined:e?.code, e?.message]
        const knownCode = (k: unknown): k is string => typeof k === 'string' && (
          Object.hasOwn(advice, k)
          || (k !== 'BAD_COMMAND' && bareCode(k) && diagnosticNextForCode(k) !== undefined)
        )
        let reason = codes.find(knownCode)
        const failed = say(name === 'bridge_health' ? HEALTH_FAILED : FAILED)
        let message = reason ? tip(reason, name)! : failed
        const jobId = reason === 'SESSION_MUST_RECONCILE' ? reconcileJobId(e) : undefined
        if (jobId) {
          message = say([`本次未提交。旧任务 ${jobId} 的结果不明，不要重发。请用户先在 DSH 核对任务 ${jobId}，确认已停止后在桥接面板解除暂停，再提交本次新任务，沿用本次的 requestId 和相同文本。`,
            `Nothing was submitted. The outcome of the older job ${jobId} is unknown; do not resend it. Ask the user to check job ${jobId} in DSH first and, once it is confirmed stopped, lift the pause in the Bridge panel. Then submit this new job with this same requestId and the same text.`])
        }
        const malformed = reason === undefined && codes.includes('BAD_COMMAND')
        if (malformed && !checked && isFields(args)) {
          if (name === 'bridge_wait' && args.id !== undefined && args.ids === undefined && (args.until === 'any' || args.until === 'all')) {
            reason = 'BAD_COMMAND'
            message = say(['until:"any" 和 "all" 只能配多笔 ids 用。单笔等结束直接传 {id}，看进展传 after 或 until:"event"。',
              'until:"any" and "all" only work with ids, for several jobs. To wait for one job to end, pass {id}; to see its progress, pass after or until:"event".'])
          } else if (name === 'bridge_list' && args.beforeId !== undefined) {
            reason = 'BAD_COMMAND'
            message = say(['历史翻页只传上一页末笔 id 作为 beforeId，可带 limit。不要同时传 open:true、afterId 或 requestId。',
              'To page back through older jobs, pass only the last id of the previous page as beforeId, with limit if you like. Do not add open:true, afterId or requestId.'])
          } else if (name === 'bridge_list' && (args.open === true || args.afterId !== undefined)) {
            reason = 'BAD_COMMAND'
            message = say(['查未结任务用 open:true，可用上一页最后一笔的 id 作 afterId。查原回执只传 requestId。',
              'For unfinished jobs use open:true, with the last id of the previous page as afterId to continue. To find an original receipt, pass only requestId.'])
          }
        }
        // Valid here, refused there: by its form, or by a rule this submit does not break.
        const submitted = checked && name === 'bridge_submit' && isFields(args) ? args : undefined
        const session = submitted?.sessionId
        const plainRefused = submitted && reason === 'ACTION_NOT_ALLOWED' && !String(submitted.text).trimStart().startsWith('/')
        if (checked && malformed || plainRefused && session !== undefined
          || submitted && reason === 'BOUND_SESSION_ONLY' && (session === undefined || session === NEW_SESSION)) {
          reason ??= 'BAD_COMMAND'
          message = say(PLUGIN_TOO_OLD)
        } else if (plainRefused) message = say(SUBMIT_REFUSED)
        const peerFull = reason === 'E_LINK_BUSY' && (e?.reason === 'busy' || e?.reason === 'already-paired')
        if (remembered) {
          if (reason === 'PAIR_REQUIRED' || reason === 'E_LINK_REVOKED' || reason === 'PAIR_EXPIRED'
            || reason === 'UNPAIRED' || (reason === 'E_LINK_PROTOCOL' && e?.reason === 'device-key')) {
            message = known(remembered.required)
          }
          if (reason === 'READ_ONLY') message = known(remembered.readOnly)
          // The grant is still there and picks up by itself once DSH is open.
          if (reason === 'E_LINK_CLOSED' || reason === 'E_LINK_UNAVAILABLE'
            || reason === 'E_LINK_DISCONNECTED' || reason === 'LINK_LOST') {
            message = known(remembered.unreachable)
          }
          // Nobody answered at all, so nothing was handed over.
          if (reason === 'E_LINK_UNAVAILABLE' && name === 'bridge_submit') message = known(remembered.notSent)
          if (peerFull) {
            message = known((name === 'bridge_submit' ? remembered.hostFullNotSent : remembered.hostFull) ?? message)
          }
          if (reason === 'SESSION_BUSY' && name === 'bridge_submit' && isFields(args) && args.sessionId === undefined) {
            message = join(message, say(['互不相干的新任务不用等：带 sessionId:"new" 另开工作会话。', 'Unrelated new jobs need not wait: open another work session with sessionId:"new".']))
          }
          if (name === 'bridge_pair' && reason === 'ALREADY_PAIRING_OR_PAIRED') {
            message = join(say(['--remembered 只使用已有授权，不打开手工配对。', '--remembered only uses existing access and does not open manual pairing.']), known(remembered.manualPair))
          }
        }
        // A refusal the table does not name keeps a bare code as its reason; free text never leaves.
        const bare = reason === undefined ? codes.find(bareCode) : undefined
        const diagNext = bare !== undefined ? tip(bare) : undefined
        if (reason === undefined && diagNext !== undefined && message === failed) message = diagNext
        if (desktopOnly && name === 'bridge_submit' && !peerFull && (reason === undefined || SUBMIT_LOOKUP_REASONS.has(reason))) {
          if (bare !== undefined) message = diagNext ?? say(['提交没有得到确认（原因码见 reason）。', 'The submission was not confirmed (reason has the code).'])
          else if (reason === undefined || reason === 'E_LINK_TIMEOUT') message = say(['未收到确认提交的回执。', 'No receipt confirmed the submission.'])
          if (diagNext === undefined || SUBMIT_LOOKUP_REASONS.has(reason ?? '')) message = join(message, say(FIND_SUBMISSION))
        }
        // One next step: the diagnosis already says what to do.
        const next = (healthError?.diagnostics as { next?: unknown } | undefined)?.next
        if (typeof next === 'string') message = next
        reason ??= bare ?? 'UNKNOWN_ERROR'
        return jsonResult({ error: { code: 'bridge_command_failed', reason, message, ...(jobId ? { jobId } : {}) },
          ...(healthError ? { diagnostics: healthError.diagnostics } : {}) }, true, locale)
      }
    })
  }

  const empty = strict({})
  const single = id.optional().describe(say(['单任务编号，与 ids 二选一', 'One job ID (not with ids)']))
  const many = ids.optional().describe(say([`1–${MAX_BATCH} 个编号，与 id 二选一`, `1–${MAX_BATCH} job IDs (not with id)`]))
  const requestId = id.describe(say(['随机号：重试用原号同文本；新活或追问换新号', 'Random ID. Retry: same ID, same text. New job or follow-up: new ID']))
  const submitText = desktopOnly ? text.describe(say(['普通文本，开头不能是 /，不能带 DSH 会话或插件引用', 'Plain text; must not start with / or contain DSH session or plugin references'])) : text
  const workerSession = desktopOnly ? id.optional().describe(say(['"new" 另开；回执 sessionId 接着问；省略发主对话',
    '"new" opens a work session; a sessionId from a receipt continues it; omit for the main chat'])) : id.optional()
  register('bridge_submit', say(desktopOnly
    ? ['发任务，凭 id 用 bridge_wait 取结果；任务只用订阅额度，不扣官方余额。'
      + 'parallel.enabled:true 可并行（上限 parallel.max，超额自动排队不丢、勿重发）；前件结束后再续问（自动取消归档）。',
    'Send a job; get its result by id with bridge_wait. Jobs use subscription quota only, never official balance. '
      + 'parallel.enabled:true allows parallel jobs (up to parallel.max; extra ones queue and are not lost, do not resend). '
      + 'Wait for the previous job in a session to end before a follow-up (archived sessions unarchive automatically).']
    : ['提交一条任务；重试同一任务时复用 requestId。', 'Submit a job. Reuse its requestId when retrying the same job.']),
    strict({ requestId, text: submitText, sessionId: workerSession,
      ...(desktopOnly ? { cwd: z.string().optional().describe(say(['完整路径；仅配 sessionId:"new" 且 parallel.folders:true',
        'Full path; only with sessionId:"new" and parallel.folders:true'])) } : {}) }),
    args => ({ kind: 'submit', ...args } as Command))
  register('bridge_status', say(['查状态（activity/waiting）、sessionId 和 result；传 id 或 ids，批量过长标 resultOmitted:true 需单查。',
    'Get state (activity/waiting), sessionId and result by id or ids. resultOmitted:true: too long for a batch, query that id alone.']),
    strict({
      id: single, ids: many,
      trace: z.boolean().optional().describe(say(['仅单 id：true 附时间线', 'Single id only: true adds the timeline'])),
    }), args => ({ kind: 'status', ...args } as Command), true)
  register('bridge_list', say(['所有 T3 对话共用任务表，只动自己派的。列任务（工作会话带 title，无答案，默认20最多100）：末笔 id 作 beforeId 翻更早；'
    + 'open:true 查未结（afterId 续页）；无任务号按 requestId 查，[] 只代表当前会话没有登记，换过会话或重新配对过勿重发。',
  'Shared job list across T3 chats; only touch your own jobs. Lists jobs (work sessions have a title; no answers; default 20, max 100): last id as beforeId pages back; '
    + 'open:true lists unfinished jobs (afterId continues). No job ID? Look up by requestId; [] only means the current session has no record, so do not resend if you changed sessions or paired again.']),
    strict({ limit, requestId: id.optional(), open: z.boolean().optional(), afterId: id.optional(), beforeId: id.optional() }),
    ({ open, ...args }) => ({ kind: 'list', ...args, ...(open ? { open } : {}) }))
  register('bridge_wait', say([`等任务结束取答案（单笔 job.result，多笔 done[].result）。`
    + '单笔 {id}，带 after 或 until:"event" 看进展；多笔传 ids，默认 any、收齐用 all。未结束（单笔 job.state、多笔 running）或 WAIT_UNCONFIRMED 按原号续等，勿重发。'
    + '只读连接无答案且 requestId 为 null。',
  'Wait for jobs to end and get answers (one: job.result; several: done[].result). '
    + 'One job: {id}; add after or until:"event" for progress. Several: ids, any (default, first one done) or all. '
    + 'Not ended (job.state, or running) or WAIT_UNCONFIRMED: wait again with the same IDs, do not resend. '
    + 'Read-only links get no answers and a null requestId.']),
    strict({
      id: single,
      ids: ids.optional().describe(say([`1–${MAX_BATCH} 个编号，配 "all"/"any"，禁传 after`, `1–${MAX_BATCH} job IDs, with "all"/"any" and no after`])),
      after: after.describe(say(['从0读 events，填 cursor 翻页；timeoutMs:0 即查，无正文', 'Read events from 0; pass cursor for the next page. timeoutMs:0 returns at once, without the answer'])),
      timeoutMs: timeoutMs.describe(say([`0–${WAIT_MAX}ms；等结束默认 ${DEFAULT_WAIT}（防 60s 超时），看进展 ${HOST_WAIT_MAX}`,
        `0–${WAIT_MAX} ms; default ${DEFAULT_WAIT} to the end (fits a 60 s client timeout), ${HOST_WAIT_MAX} for progress`])),
      until: z.enum(['event', 'terminal', 'any', 'all']).optional().describe(say(['单笔默认 terminal，进展用 event；ids 用 any/all', 'One job: terminal (default), or event for progress; ids: any/all'])),
    }), args => ({ kind: 'wait', ...args } as McpWaitCommand))
  register('bridge_cancel', say(['取消任务（所有 T3 对话共用任务表，只动自己派的）；传 id 或 ids。排队即 cancelled，'
    + '运行中先 cancelling，同会话续发前 bridge_wait({id,until:"terminal"})。',
  'Cancel jobs by id or ids (shared job list across T3 chats; only cancel your own). Queued jobs are cancelled at once; '
    + 'running ones turn cancelling first, so call bridge_wait({id,until:"terminal"}) before sending more to that session.']),
    strict({ id: single, ids: many }), args => ({ kind: 'cancel', ...args } as Command), true)
  const pick = z.string().min(1).max(32).refine(isValidPick, say(['只允许 auto、go、ollama 或已登记的新线路名（不允许 official）', 'Use auto, go, ollama or a registered route name (official is not allowed)']))
    .optional().describe(say(['auto 或回执 subscriptionRoutes 订阅线路名（禁付费）', 'auto or a name from subscriptionRoutes in the reply (no paid routes)']))
  // Desktop bindings always refuse a named sessionId on bridge_route; keep it only on the non-desktop ACP surface.
  register('bridge_route', say(desktopOnly
    ? ['查线路与额度（meters.*.eligible、subscriptionRoutes）。仅用户要求时传 pick 改主会话及并行工作会话（用户手改除外）。',
      'Get routes and quota (meters.*.eligible, subscriptionRoutes). Pass pick only when the user asks: it changes the main session and parallel work sessions, except ones the user set by hand.']
    : ['查线路与额度（meters.*.eligible、subscriptionRoutes）。仅用户要求时传 pick 改线路；sessionId 可指定会话。',
      'Get routes and quota (meters.*.eligible, subscriptionRoutes). Pass pick to change the route only when the user asks; sessionId names a session.']),
    strict({ pick, ...(desktopOnly ? {} : { sessionId: id.optional() }) }), args => ({ kind: 'route', ...args } as Command))
  register('bridge_pair', say(remembered ? ['记住本机不用配对码，改授权去 DSH 面板。', 'This computer is remembered, so no pairing code is needed. Access is changed in the DSH panel.']
    : ['用面板连接名配对，把六位码给用户在 DSH 确认（发任务勾选允许发送），勿代确认；确认后再调 bridge_connection，勿轮询。',
      'Pair with the connection name from the DSH panel. Give the user the six-digit code to confirm in DSH (tick send permission to allow sending); never confirm it yourself. Call bridge_connection after they confirm; do not poll.']),
    strict({ alias }), args => ({ kind: 'pair', ...args }))
  register('bridge_connection', say(remembered ? ['查连接、发送权限和并行配额。', 'Check the connection, send permission and parallel limits.']
    : ['查配对和发送权限；发码后等用户确认再查，勿轮询。', 'Check pairing and send permission. After giving out a code, wait for the user to confirm before checking; do not poll.']),
    empty, () => ({ kind: 'connection' }))
  register('bridge_disconnect', join(say(remembered
    ? ['断开，保留本机授权，不会取消任务。重开 T3 会话可自动连接。', 'Disconnect. This computer keeps its access and no job is cancelled. Reopening the T3 chat reconnects automatically.']
    : ['断开后需重新配对，已派任务可能继续运行。', 'Disconnect. Pairing is needed again afterwards, and jobs already sent may keep running.']),
  say(['取消用 bridge_cancel。仅用户要求或 diagnostics.next 要求时调。', 'To cancel, use bridge_cancel. Call only when the user or diagnostics.next asks for it.'])),
    empty, () => ({ kind: 'disconnect' }))
  register('bridge_health', say(['首次或出错先调，照 diagnostics.next 做。write:false/allowSend:false 只读（禁发单/取消/改线，不给答案和标题）。'
    + 'parallel:{enabled,max,running,queued,folders}，running 含等线路和正在停的。疑限流查 bridge_route。',
  'Call first, and after any error, then do what diagnostics.next says. write:false or allowSend:false means read-only (no sending, cancelling or route changes; no answers or titles). '
    + 'parallel:{enabled,max,running,queued,folders}; running includes jobs waiting for a route or stopping. If you suspect rate limits, check bridge_route.']),
    empty, () => ({ kind: 'health' }))
  return server
}

/** Runs until the stdio transport closes and the owner's cleanup completes. */
export async function serveMcp(handle: Handle, onClose: () => void | Promise<void>, desktopOnly=false, desktop: DesktopTools = {}): Promise<void> {
  const transport = new StdioServerTransport()
  const closed = Promise.withResolvers<void>()
  serveStdio(() => createServer(handle,desktopOnly,desktop), { transport })
  // The SDK owns transport teardown; let its close callback run before the owner's cleanup.
  const sdkClose = transport.onclose
  transport.onclose = () => {
    try {
      sdkClose?.()
    } finally {
      closed.resolve()
    }
  }
  await closed.promise
  await onClose()
}
