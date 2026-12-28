/**
 * Asynchronous host action handlers for SessionPanel:
 * read/refresh, enable, pair accept/reject, cancel/reconcile/batch-reconcile,
 * parallel/folders toggles, worker cleanup, remember/forget device, disconnect/disable.
 */
import { useCallback, useRef, useState, type Dispatch, type RefObject, type SetStateAction } from 'react'
import { localize } from '../i18n.ts'
import {
  DEVICE_CLEANUP,
  STALE_REVIEW_TEXT,
  UNCONFIRMED,
  describeError,
  isStaleReviewError,
  notSaved,
} from '../panel-errors.ts'
import {
  connectedSessionProfiles,
  BATCH_UNCONFIRMED,
  batchOutcome,
  batchOutcomeNotice,
  batchSessionCount,
  canInterruptRead,
  cleanupText,
  endedLink,
  disableReach,
  hasNextReview,
  linkKey,
  normalizeCode,
  parallelOf,
  reviewBlocked,
  reviewLifted,
  type BatchReview,
  type BatchReviewTarget,
  type BridgeView,
  type Cancel,
  type CopyResult,
  type DisconnectCause,
  type JobAction,
  type PanelAction,
} from '../panel-jobs.ts'
import type { ClientConfigAction, ClientConfigResult, ParallelView } from '../remote.ts'
import {
  copyActionNotice,
  disableActionPlan,
  disconnectActionPlan,
  foldersSavedNotice,
  forgetActionPlan,
  pairActionPlan,
  parallelSavedNotice,
  rememberOutcomeNotice,
} from './panelActionPlans.ts'
import type { ActionPlan, ManageConfirm, PanelNotice } from './PanelPrimitives.tsx'

/** The controller retired a manual read because a newer request took its place. */
export class ReadDiscardedError extends Error {
  readonly code = 'harness-bridge/read-discarded'
  constructor() {
    super('本次读取已结束。')
    this.name = 'ReadDiscardedError'
  }
}

export type ConnTrackState = {
  prev: boolean
  ever: boolean
  lastExpiresAt?: number
  cause: DisconnectCause
  link?: string
}

export type UsePanelActionsInput = {
  view: BridgeView
  send: (a: PanelAction) => Promise<BridgeView>
  live: boolean
  remembered: boolean
  manualActive: boolean
  needsCleanup: boolean
  parallel: ParallelView | undefined
  notice: PanelNotice | null
  batchConfirm: BatchReview | null
  unconfirmedView: BridgeView | null
  failedCleanupView: BridgeView | null
  manualDisconnectRef: RefObject<boolean>
  refocusRef: RefObject<boolean>
  setRunning: Dispatch<SetStateAction<string | null>>
  setNotice: Dispatch<SetStateAction<PanelNotice | null>>
  setReadSeq: Dispatch<SetStateAction<number>>
  setReadResult: Dispatch<SetStateAction<{ view: BridgeView; error?: string } | null>>
  setCancels: Dispatch<SetStateAction<ReadonlyMap<string, Cancel>>>
  setConfirming: Dispatch<SetStateAction<JobAction | null>>
  setBatchConfirm: Dispatch<SetStateAction<BatchReview | null>>
  setBatchScripted: Dispatch<SetStateAction<boolean>>
  setUnconfirmedView: Dispatch<SetStateAction<BridgeView | null>>
  setFailedCleanupView: Dispatch<SetStateAction<BridgeView | null>>
  setManageOpen: Dispatch<SetStateAction<boolean>>
  setManageConfirm: Dispatch<SetStateAction<ManageConfirm | null>>
  setCleanupAsk: Dispatch<SetStateAction<boolean>>
  setParallelDraft: Dispatch<SetStateAction<{ enabled: boolean; max: number } | null>>
  setParallelError: Dispatch<SetStateAction<string | null>>
  setFoldersDraft: Dispatch<SetStateAction<boolean | null>>
  setFoldersError: Dispatch<SetStateAction<string | null>>
  setConnTrack: Dispatch<SetStateAction<ConnTrackState>>
}

/** Clears a notice about saved access once that access is gone. It has to have been true in this panel first. */
export function useHeldNotice(notice: PanelNotice | null, view: BridgeView, setNotice: (notice: null) => void) {
  const [held, setHeld] = useState<PanelNotice | null>(null)
  if (!notice?.holds) return
  const holds = notice.holds(view)
  if (holds && held !== notice) setHeld(notice)
  if (!holds && held === notice) setNotice(null)
}

export function usePanelActions(input: UsePanelActionsInput) {
  const inflight = useRef<{ read: boolean } | null>(null)
  const latest = useRef(input)
  latest.current = input

  const run = useCallback(async (key: string, action: PanelAction, start?: () => void): Promise<BridgeView | string | null> => {
    const s = latest.current
    if (inflight.current && !(inflight.current.read && canInterruptRead(action))) return null
    const operation = { read: action.kind === 'read' }
    inflight.current = operation
    if (action.kind === 'disable' || action.kind === 'forgetDevice' || action.kind === 'clear-revoked' || action.kind === 'remember'
      || action.kind === 'disconnect' || action.kind === 'disconnect-manual' || action.kind === 'revoke-profile') s.setBatchConfirm(null)
    s.setRunning(key)
    try {
      start?.()
      const result = await s.send(action)
      return inflight.current === operation ? result : null
    } catch (error) {
      if (operation.read && error instanceof ReadDiscardedError) return null
      return inflight.current === operation ? describeError(error) : null
    } finally {
      if (inflight.current === operation) {
        inflight.current = null
        s.setRunning(null)
      }
    }
  }, [])

  const refreshStatus = useCallback(async (force = false) => {
    const s = latest.current
    const before = s.notice
    const viewAtStart = s.view
    const supportsRefresh = viewAtStart.route?.officialBalanceServesT3 !== undefined
      || viewAtStart.canEnrollProfile === true
      || viewAtStart.rememberedProfiles !== undefined
      || viewAtStart.revokedProfile !== undefined
    const action: PanelAction = force && viewAtStart.simulation === false && supportsRefresh
      ? { kind: 'read', refresh: true }
      : { kind: 'read' }
    const result = await run('read', action)
    if (result === null) return
    if (typeof result !== 'string') {
      if (latest.current.unconfirmedView) latest.current.setUnconfirmedView(null)
      if (before && before.tone !== 'err') latest.current.setNotice(current => current === before ? null : current)
      latest.current.setReadSeq(seq => seq + 1)
    }
    latest.current.setReadResult(typeof result === 'string' ? { view: viewAtStart, error: result } : { view: result })
  }, [run])

  const perform = useCallback(async (key: string, action: PanelAction, plan: ActionPlan) => {
    const viewAtStart = latest.current.view
    const enVerb = plan.actionEn ?? localize(plan.action, 'en')
    const result = await run(key, action, () => {
      latest.current.setNotice({ tone: 'info', text: `正在${plan.action}…`, en: `${enVerb}…` })
    })
    if (result === null) return
    const s = latest.current
    if (typeof result === 'string') {
      const named = action.kind === 'revoke-profile' || action.kind === 'enroll-profile'
      // Only for T3's own record: the notice of a named tool must outlast the next read of T3's state.
      if (result === DEVICE_CLEANUP && !named) {
        s.setFailedCleanupView(viewAtStart)
        s.setNotice({ tone: 'err', text: result + '。' })
        void refreshStatus()
      } else {
        s.setNotice({
          tone: 'err',
          text: `${plan.action}：${result}。`,
          en: `${enVerb}: ${localize(result, 'en')}.`,
        })
        // The next click must be about what is there now.
        if (named) void refreshStatus()
      }
    } else if (action.kind === 'reconcile' && hasNextReview(result, viewAtStart, action.id)) {
      s.setNotice({
        tone: 'warn',
        text: '这个会话另有任务待核实，仍暂停接收新任务。请到会话中逐笔核对。',
        en: 'Another task in this session still needs review; new tasks remain paused. Check each one in the conversation.',
      })
    } else if (!plan.check || plan.check(result)) {
      const disconnect = action.kind === 'disconnect' || action.kind === 'disconnect-manual'
      if (disconnect && !result.connected) {
        s.manualDisconnectRef.current = true
        const note = linkKey(endedLink(result))
        s.setConnTrack(prev => ({
          prev: false, ever: prev.ever || viewAtStart.connected, lastExpiresAt: undefined, cause: 'manual', link: note ?? prev.link,
        }))
      }
      if (disconnect || action.kind === 'disable') {
        s.setManageOpen(false)
        s.refocusRef.current = true
      }
      const holds = action.kind === 'enroll-profile'
        ? (v: BridgeView) => plan.check?.(v) !== false && !connectedSessionProfiles(v).includes(action.profile) : undefined
      s.setNotice(holds?.(result) === false ? null : {
        tone: 'ok',
        text: typeof plan.done === 'function' ? plan.done(result) : plan.done,
        en: plan.doneEn !== undefined ? (typeof plan.doneEn === 'function' ? plan.doneEn(result) : plan.doneEn) : undefined,
        ...(holds ? { holds } : {}),
      })
    } else {
      s.setNotice({
        tone: 'err',
        text: `${plan.action}：${UNCONFIRMED}。`,
        en: `${enVerb}: ${localize(UNCONFIRMED, 'en')}.`,
      })
    }
  }, [run, refreshStatus])

  const cleanupWorkers = useCallback(async () => {
    latest.current.setCleanupAsk(false)
    const result = await run('workers-cleanup', { kind: 'workers-cleanup' })
    if (result === null) return
    if (typeof result === 'string') {
      latest.current.setNotice({ tone: 'err', text: `清理会话：${result}。`, en: `Archive sessions: ${localize(result, 'en')}.` })
      return
    }
    latest.current.setNotice({ tone: 'ok', text: cleanupText((result as { cleanup?: unknown }).cleanup) })
  }, [run])

  const changeParallel = useCallback(async (next: { enabled: boolean; max: number }) => {
    const s = latest.current
    const prevParallel = s.parallel
    if (!prevParallel) return
    s.setParallelError(null)
    s.setParallelDraft(next)
    const result = await run('parallel', { kind: 'parallel', ...next })
    latest.current.setParallelDraft(null)
    if (result === null) return
    if (typeof result === 'string') {
      latest.current.setParallelError(notSaved(result))
      return
    }
    const got = parallelOf(result)
    if (!got || got.enabled !== next.enabled || (next.enabled && got.max !== next.max)) {
      latest.current.setParallelError(notSaved('DSH 没有确认这次改动'))
      return
    }
    latest.current.setNotice(parallelSavedNotice(next, prevParallel.enabled))
  }, [run])

  const changeFolders = useCallback(async (enabled: boolean) => {
    const s = latest.current
    s.setFoldersError(null)
    s.setFoldersDraft(enabled)
    const result = await run('folders', { kind: 'folders', enabled })
    latest.current.setFoldersDraft(null)
    if (result === null) return
    if (typeof result === 'string') {
      latest.current.setFoldersError(notSaved(result))
      return
    }
    if ((parallelOf(result)?.folders ?? false) !== enabled) {
      latest.current.setFoldersError(notSaved('DSH 没有确认这次改动'))
      return
    }
    latest.current.setNotice(foldersSavedNotice(enabled))
  }, [run])

  const cancelJob = useCallback(async (id: string) => {
    const result = await run(`cancel:${id}`, { kind: 'cancel', id }, () => {
      latest.current.setConfirming(null)
      latest.current.setCancels(prev => new Map(prev).set(id, 'sending'))
    })
    if (result !== null) {
      latest.current.setCancels(prev => new Map(prev).set(id, typeof result === 'string' ? { error: result } : 'sent'))
    }
  }, [run])

  const reconcileJob = useCallback((id: string) => {
    const viewAtStart = latest.current.view
    latest.current.setConfirming(null)
    void perform(`reconcile:${id}`, { kind: 'reconcile', id }, {
      action: '解除会话暂停',
      actionEn: 'Resume session',
      done: '已解除会话暂停。原任务已确认停止，结果仍不明，不会自动重发。',
      doneEn: 'Session resumed. The original task was confirmed stopped; outcome remains unknown and will not auto-resend.',
      check: v => reviewLifted(v, viewAtStart, id),
    })
  }, [perform])

  const reconcileBatch = useCallback(async (targets: readonly BatchReviewTarget[]) => {
    const s = latest.current
    const viewAtStart = s.view
    const currentBatch = s.batchConfirm
    if (inflight.current || targets.length === 0 || s.unconfirmedView || !currentBatch || currentBatch.binding !== viewAtStart.reviewBatch) return
    const sessionTotal = batchSessionCount(targets)
    inflight.current = { read: false }
    s.setBatchConfirm(null)
    s.setBatchScripted(false)
    s.setRunning('reconcile:batch')
    s.setNotice({
      tone: 'info',
      text: `正在放开 ${sessionTotal} 个会话…`,
      en: `Resuming ${sessionTotal} ${sessionTotal === 1 ? 'session' : 'sessions'}…`,
    })
    const unknown = (snapshot = viewAtStart) => {
      latest.current.setUnconfirmedView(snapshot)
      latest.current.setNotice(BATCH_UNCONFIRMED)
    }
    const reviewIndividually = async () => {
      const bySession = new Map<string, { held: boolean; failed: boolean; more: boolean }>()
      let lastError = ''
      const excluded = new Set<string>()
      for (const target of targets) {
        const key = target.sessionId ?? target.id
        const entry = bySession.get(key) ?? { held: false, failed: false, more: false }
        bySession.set(key, entry)
        if (excluded.has(target.id)) { entry.held = true; continue }
        try {
          const latestView = await latest.current.send({ kind: 'reconcile', id: target.id })
          if (latestView?.sessionId !== viewAtStart.sessionId || !latestView.enabled || !Array.isArray(latestView.jobs)
            || latestView.reviewBatch !== undefined) return
          for (const job of latestView.jobs) {
            if (job.needsReview !== true || reviewBlocked(latestView, job)) excluded.add(job.id)
          }
          if (hasNextReview(latestView, viewAtStart, target.id)) entry.more = true
          else if (reviewLifted(latestView, viewAtStart, target.id)) entry.more = false
          else { entry.failed = true; lastError = 'DSH 未返回预期状态' }
        } catch (error) {
          entry.failed = true
          lastError = describeError(error)
        }
      }
      let ok = 0
      let held = 0
      let more = 0
      for (const state of bySession.values()) {
        if (state.failed) continue
        if (state.held) held++
        else if (state.more) more++
        else ok++
      }
      return { ok, held, more, lastError }
    }
    try {
      const { binding } = currentBatch
      const latestView = binding === undefined ? undefined
        : await s.send({ kind: 'reconcile-batch', binding, ids: targets.map(t => t.id) })
      const result = binding === undefined ? await reviewIndividually()
        : latestView && batchOutcome(latestView, viewAtStart, targets)
      if (!result) return unknown(latestView)
      latest.current.setNotice(batchOutcomeNotice(result, sessionTotal, binding !== undefined))
    } catch (error) {
      if (isStaleReviewError(error)) {
        latest.current.setNotice({ tone: 'err', text: `${STALE_REVIEW_TEXT}。` })
        return
      }
      unknown()
    } finally {
      inflight.current = null
      latest.current.setRunning(null)
    }
  }, [])

  const answer = useCallback((id: string, accept: boolean, allowSend: boolean, typed: string, extended = false) => {
    const s = latest.current
    const current = s.view.pending
    if (!current || current.id !== id || (accept && normalizeCode(current.code) !== typed)) {
      s.setNotice({
        tone: 'err',
        text: '配对请求已变化，未作任何确认。请重新核对校验码。',
        en: 'Pairing request changed; nothing was confirmed. Check the verification code again.',
      })
      return
    }
    const wantExtended = accept && s.live && extended
    const action: PanelAction = wantExtended
      ? { kind: 'pair', id, accept, allowSend: accept && allowSend, extended: true }
      : { kind: 'pair', id, accept, allowSend: accept && allowSend }
    void perform(accept ? 'pair:accept' : 'pair:reject', action, pairActionPlan(id, accept, allowSend, s.live, wantExtended))
  }, [perform])

  const enableBridge = useCallback((alias: string) => {
    void perform('enable', { kind: 'enable', alias }, {
      action: '启用桥接',
      actionEn: 'Enable bridge',
      check: v => v.enabled && v.alias !== '',
      done: '已启用桥接。',
      doneEn: 'Bridge enabled.',
    })
  }, [perform])

  const forget = useCallback((clearing?: boolean) => {
    const s = latest.current
    if (s.view === s.failedCleanupView) return
    const retry = s.view.remember?.cleanupPending
    if (retry && (!s.view.remember?.grant?.isCurrentSession || s.view.rememberVersion === undefined)) {
      s.setNotice({
        tone: 'err',
        text: '请在原会话刷新状态后清除本机的旧记录。',
        en: 'Refresh status in the original session before clearing the old device record.',
      })
      return
    }
    const wasCleanup = s.needsCleanup
    const action: PanelAction = retry
      ? { kind: 'clear-revoked', version: s.view.rememberVersion! }
      : { kind: 'forgetDevice' }
    void perform('forgetDevice', action, forgetActionPlan(clearing, wasCleanup))
  }, [perform])

  const rememberDevice = useCallback((allowSend: boolean, verb: string, verbEn: string) => {
    const s = latest.current
    const viewAtStart = s.view
    const action: PanelAction = viewAtStart.rememberVersion !== undefined
      ? { kind: 'remember', allowSend, version: viewAtStart.rememberVersion }
      : { kind: 'remember', allowSend }
    void run('remember', action, () => latest.current.setNotice({ tone: 'info', text: `正在${verb}…`, en: `${verbEn}…` })).then(result => {
      if (result === null) return
      const outcome = rememberOutcomeNotice(result, viewAtStart, allowSend, verb, verbEn)
      latest.current.setNotice(outcome.notice)
      if (outcome.refresh) void refreshStatus()
    })
  }, [run, refreshStatus])

  const disconnect = useCallback(() => {
    const manual = latest.current.manualActive
    void perform(manual ? 'disconnect-manual' : 'disconnect', { kind: manual ? 'disconnect-manual' : 'disconnect' }, disconnectActionPlan(manual))
  }, [perform])

  const confirmRevoke = useCallback(() => {
    latest.current.setManageConfirm(null)
    void perform('disconnect', { kind: 'disconnect' }, {
      action: '撤销本机授权',
      actionEn: 'Revoke device grant',
      check: v => !v.connected && v.remembered !== true,
      done: '已撤销本机授权并断开连接。如需再连，请在 T3 里重新发起手动配对，由你本人输入 6 位数字并按原任务号核对结果。',
      doneEn: 'Revoked device grant and disconnected. To reconnect, initiate manual pairing from T3, enter the 6-digit code, and check results by original task ID.',
    })
  }, [perform])

  const confirmDisable = useCallback(() => {
    const { view } = latest.current
    latest.current.setManageConfirm(null)
    void perform('disable', { kind: 'disable' }, disableActionPlan(disableReach(view), view.sessionId))
  }, [perform])

  const runClientConfig = useCallback(async (action: ClientConfigAction): Promise<ClientConfigResult | string | null> => {
    const result = await run('client-config', action)
    if (result === null || typeof result === 'string') return result
    // The notice of the saved access asks for this very step.
    if (/^(written|already-configured)$/.test(result.clientConfig?.status ?? '')) latest.current.setNotice(notice => notice?.holds ? null : notice)
    return result.clientConfig ?? UNCONFIRMED
  }, [run])

  const copied = useCallback((what: string, result: CopyResult, whatEn?: string) => {
    latest.current.setNotice(copyActionNotice(what, result, whatEn))
  }, [])

  return {
    perform, refreshStatus, cleanupWorkers, changeParallel, changeFolders, cancelJob, reconcileJob,
    reconcileBatch, answer, enableBridge, forget, rememberDevice, disconnect, confirmRevoke, confirmDisable, copied, runClientConfig,
  }
}
