/**
 * Pure ActionPlan and PanelNotice builders shared by `usePanelActions.ts`.
 *
 * Strictly zero React/DOM/`@deepseek-ai/*`/CSS/network dependencies.
 */
import { localize } from '../i18n.ts'
import {
  DEVICE_CLEANUP,
  UNCONFIRMED,
  formatRememberFailure,
  isStaleRememberNotice,
} from '../panel-errors.ts'
import {
  PARALLEL_LIMIT,
  disableNames,
  hasNamedProfiles,
  parallelUpTo,
  workerAccess,
  type BridgeView,
  type CopyResult,
  type DisableReach,
} from '../panel-jobs.ts'
import type { ActionPlan, PanelNotice } from './PanelPrimitives.tsx'

export function parallelSavedNotice(next: { enabled: boolean; max: number }, prevEnabled: boolean): PanelNotice {
  return {
    tone: 'ok',
    text: !next.enabled ? '已关闭同时派多笔。在跑的会做完，不再新建会话。'
      : !prevEnabled ? `已打开：T3 ${parallelUpTo(next.max)}。`
      : next.max >= PARALLEL_LIMIT ? '上限改成不限，自动跟订阅名额。' : `上限改成 ${next.max} 个工作会话。`,
    en: !next.enabled ? 'Parallel dispatch turned off. Running tasks will finish; no new work sessions will open.'
      : !prevEnabled ? `Enabled: T3 can use ${localize(parallelUpTo(next.max), 'en')}.`
      : next.max >= PARALLEL_LIMIT ? 'Limit set to unlimited (auto-scaling with subscription quota).' : `Limit updated to ${next.max} work sessions.`,
  }
}

export function foldersSavedNotice(enabled: boolean): PanelNotice {
  return {
    tone: 'ok',
    text: enabled ? '已打开：T3 可以自己选文件夹开新会话，不用再输码或换绑。'
      : '已关闭：T3 不能再自己选文件夹，正在那些文件夹里跑的已叫停。',
    en: enabled ? 'Enabled: T3 can pick folders and open new work sessions without re-pairing or switching sessions.'
      : 'Disabled: T3 can no longer pick custom folders; tasks running in those folders have been asked to stop.',
  }
}

export function pairActionPlan(
  id: string, accept: boolean, allowSend: boolean, live: boolean, wantExtended: boolean,
): ActionPlan {
  const gone = (v: BridgeView) => v.pending?.id !== id
  if (!accept) {
    return {
      action: '拒绝配对',
      actionEn: 'Reject pairing',
      check: gone,
      done: '已拒绝该配对请求。',
      doneEn: 'Pairing request rejected.',
    }
  }
  const durationNote = wantExtended ? '（本次保持连接 12 小时，断开或重启即失效，可随时撤销）' : ''
  const durationNoteEn = wantExtended ? ' (kept connected up to 12h; expires on disconnect or restart; revocable anytime)' : ''
  return {
    action: '确认配对',
    actionEn: 'Confirm pairing',
    check: v => gone(v) && v.connected && (!wantExtended || v.extended === true)
      && (v.sessionLinks ? v.sessionLinks.manual === (allowSend ? 'write' : 'read') : v.allowSend === allowSend),
    done: !allowSend ? v => `已确认配对${durationNote}。本次手动配对只能查看。`
      + (workerAccess(v) ? '记住本机仍可发单，任务只用订阅额度，不扣官方余额。' : '')
      : live ? `已确认配对${durationNote}。这个工具可以查看、发送和取消任务。任务只用订阅额度，不扣官方余额。`
      : '已确认配对：这个工具可以查看和取消任务，会话空闲后可发送任务。',
    doneEn: !allowSend ? v => `Pairing confirmed${durationNoteEn}. This manual pairing is read-only.`
      + (workerAccess(v) ? ' Your remembered grant can still send tasks. Tasks use subscription quota only; official balance is not billed.' : '')
      : live ? `Pairing confirmed${durationNoteEn}. This tool can view, send, and cancel tasks. Tasks use subscription quota only; official balance is not billed.`
      : 'Pairing confirmed: this tool can view and cancel tasks, and send tasks when the session is idle.',
  }
}

export function forgetActionPlan(clearing: boolean | undefined, wasCleanup: boolean): ActionPlan {
  if (clearing) {
    return {
      action: '清除旧记录',
      actionEn: 'Clear old record',
      check: v => !!v.remember && !v.remember.unreadableRecord && !v.remember.grant,
      done: '已清除旧记录。你可以刷新状态或重新记住这台电脑。',
      doneEn: 'Cleared old record. You can refresh status or remember this device again.',
    }
  }
  return {
    action: '撤销记住本机',
    actionEn: 'Revoke remembered device',
    check: v => !!v.remember && !v.remember.grant && !v.remember.unreadableRecord && !v.remembered,
    done: v => wasCleanup ? '已撤销记住本机，已清除残留记录。请核对原任务状态。'
      : '已撤销记住本机，已请求停止它派出的任务。'
        + (v.sessionLinks && v.sessionLinks.manual !== 'off' ? '手动配对仍在。' : ''),
    doneEn: v => wasCleanup ? 'Revoked remembered device and cleared leftover record. Verify original task status.'
      : 'Revoked remembered device and requested stopping its dispatched tasks.'
        + (v.sessionLinks && v.sessionLinks.manual !== 'off' ? ' Manual pairing remains active.' : ''),
  }
}

export function rememberOutcomeNotice(
  result: BridgeView | string, viewAtStart: BridgeView, allowSend: boolean, verb: string, verbEn: string,
): { notice: PanelNotice; refresh: boolean } {
  if (typeof result === 'string') {
    const stale = isStaleRememberNotice(result)
    return {
      refresh: stale,
      notice: {
        tone: 'err',
        text: formatRememberFailure(verb, result),
        en: stale
          ? 'Panel updated; click once more (refreshed automatically).'
          : `${verbEn}: ${localize(result.replace(/[。.]+$/u, ''), 'en')}.`,
      },
    }
  }
  if (result.remember?.grant?.isCurrentSession === true && result.remember.grant.write === allowSend) {
    const unchanged = viewAtStart.remembered && viewAtStart.remember?.grant?.isCurrentSession && viewAtStart.remember.grant.write === allowSend
    return {
      refresh: false,
      notice: {
        tone: 'ok',
        text: unchanged
          ? `记住权限没有变化（${allowSend ? '可发单' : '只能查看'}）。`
          : `已${verb}（${allowSend ? '可发单' : '只能查看'}），立即生效。`,
        en: unchanged
          ? `Remembered permission unchanged (${allowSend ? 'can send' : 'read-only'}).`
          : `${verbEn} (${allowSend ? 'can send' : 'read-only'}) applied immediately.`,
      },
    }
  }
  return {
    refresh: false,
    notice: { tone: 'err', text: `${verb}：${UNCONFIRMED}。`, en: `${verbEn}: ${localize(UNCONFIRMED, 'en')}.` },
  }
}

export function disconnectActionPlan(manualActive: boolean): ActionPlan {
  if (manualActive) {
    return {
      action: '断开手动配对',
      actionEn: 'Disconnect manual pairing',
      check: v => v.sessionLinks?.manual === 'off',
      done: v => '已断开手动配对，并请求停止它派出的任务。'
        + (v.remembered ? '记住本机仍有效。' : '') + '请核对任务状态。',
      doneEn: v => 'Disconnected manual pairing and requested stopping its tasks.'
        + (v.remembered ? ' Remembered device grant stays active.' : '') + ' Verify task status.',
    }
  }
  return {
    action: '断开连接',
    actionEn: 'Disconnect',
    check: v => !v.connected,
    done: '已断开连接。断开不等于任务已完成，请以任务状态为准。',
    doneEn: 'Disconnected. Disconnecting does not mean tasks finished; check task status.',
  }
}

/** What is left of T3's saved access, by the host's answer: it may have moved, gone or broken since the owner looked. */
function t3Left({ remember }: BridgeView): { zh: string; en: string } | undefined {
  if (remember?.cleanupPending) return { zh: DEVICE_CLEANUP + '。', en: localize(DEVICE_CLEANUP, 'en') + '.' }
  if (remember?.unreadableRecord) return {
    zh: 'T3 的授权记录已损坏，可能没有撤销。请重新启用桥接，在「管理连接」里核对后点「清除旧记录」。',
    en: 'T3\'s saved access record is damaged and may not be revoked. Enable the bridge again, review it under Manage connection and choose "Clear old record".',
  }
  if (!remember?.grant) return undefined
  return remember.grant.isCurrentSession
    ? { zh: 'T3 的授权保留，要去掉请用「撤销记住本机」。', en: 'T3 keeps its saved access. To remove it, use "Revoke remembered device".' }
    : { zh: 'T3 在另一会话的授权保留。', en: 'T3 keeps its saved access to another session.' }
}

export function disableActionPlan(reach: DisableReach, sessionId: string): ActionPlan {
  const revoked = (v: BridgeView) => ({ ...reach, t3: reach.t3 && !t3Left(v) })
  return {
    action: '停用桥接',
    actionEn: 'Disable bridge',
    check: v => !v.enabled && !hasNamedProfiles(v),
    done: v => reach.named
      ? `已停用本会话的桥接，并撤销了这些工具的授权：${disableNames(revoked(v), sessionId, 'zh')}。${t3Left(v)?.zh ?? ''}请核对在途任务的结果。`
      : t3Left(v) ? '已停用本会话的桥接。' + t3Left(v)!.zh
      : reach.t3
        ? '已停用桥接并撤销本机授权。请先核对已有输出；重新启用后请在 T3 重新手动配对。'
        : '已停用桥接，外部工具无法再连接本会话。停用不等于任务已完成，请在会话中核对已有输出。',
    doneEn: v => reach.named
      ? `Bridge disabled for this session. Access revoked for: ${disableNames(revoked(v), sessionId, 'en')}.${t3Left(v) ? ' ' + t3Left(v)!.en : ''} Check any jobs that were in progress.`
      : t3Left(v) ? 'Disabled bridge for this session. ' + t3Left(v)!.en
      : reach.t3
        ? 'Disabled bridge and revoked device grant. Verify existing output; re-pair manually from T3 after re-enabling.'
        : 'Disabled bridge; external tools can no longer connect to this session. Disabling does not mean tasks have finished—verify output in the conversation.',
  }
}

export function copyActionNotice(what: string, result: CopyResult, whatEn?: string): PanelNotice {
  const labelEn = whatEn ?? localize(what, 'en')
  return result === 'copied'
    ? { tone: 'ok', text: `已复制${what}。`, en: `Copied ${labelEn}.` }
    : result === 'selected'
      ? { tone: 'info', text: `已选中${what}，请按 Ctrl+C 复制。`, en: `Selected ${labelEn}. Press Ctrl+C to copy.` }
      : { tone: 'warn', text: `无法自动复制，请手动选中${what}后复制。`, en: `Could not copy automatically. Select ${labelEn} and copy manually.` }
}
