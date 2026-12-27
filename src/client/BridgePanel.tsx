/**
 * Harness Bridge panel for DSH 0.3.0-rc.2: presentational only.
 *
 * The main controller owns the trigger button, the dialog around this panel, the
 * remote channel behind `send`, and the stylesheet (bridge.css and trace.css are
 * merged by the build script and never imported here). The host enforces every
 * rule this panel explains: pairing per session, off by default, status-only by
 * default, 5 min idle / 30 min hard expiry. The panel makes those rules visible
 * and never offers anything looser:
 *  - a pairing is confirmed only after the user types the code T3 shows and it
 *    matches this session's pending request (the panel never displays the code);
 *  - another session, or a new or replaced request, resets every draft, so an old
 *    prompt is never confirmed on behalf of a new one;
 *  - sending tasks is a separate opt-in, unchecked by default. It never stands for
 *    paid usage, tools or approvals; no field asks for a key or password;
 *  - Enter in text fields or confirmations never triggers confirmation by mistake,
 *    and Chinese IME composition never causes premature errors or dialog closes.
 *
 * Layout (0.2.3): a compact header that never scrolls (title, connection status,
 * when the state was last confirmed, 刷新状态 and 关闭), a feedback strip under it,
 * one scrolling body and a slim footer (管理连接 and 关闭). The body puts what is
 * used most first: a pairing request, the connection in one glance, the route
 * actually taken, the current and recent tasks with their timelines, and what is
 * left of each subscription. Session details, host diagnostics and rules open on
 * demand; disconnecting, revoking and disabling sit behind 管理连接 in the footer.
 * A refresh never remounts anything, so focus, scroll position, open details and
 * typed input survive it; a failed refresh keeps the last confirmed state and says
 * so instead of presenting it as current.
 *
 * Two hosts speak to it:
 *  - The real Desktop bridge (`view.simulation === false`). Tasks T3 sends run on
 *    the user's own subscription through Flash 1214 · 智能订阅
 *    (smart-flash-live/flash-1214). When Smart Flash is not loaded, host
 *    diagnostics stay visible and actionable.
 *  - The old simulation plugin (`simulation: true`, a simulated provider or route
 *    data): kept compatible and marked as a simulation.
 */
import { Fragment, useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore, type KeyboardEvent, type ReactNode, type RefObject } from 'react'
import { TraceView, traceErrorLabel } from './TraceView.tsx'
import { getUiLocale, localize, subscribeUiLocale, t, toggleUiLocale, type UiLocale } from './i18n.ts'
import {
  DEVICE_CLEANUP, LIVE_NAME, STALE_REVIEW_TEXT, UNCONFIRMED, describeError, formatRememberFailure,
  isStaleRememberNotice, isStaleReviewError, normalizeReasonCode, notSaved, redact, sessionReason,
} from './panel-errors.ts'
import {
  LIVE_ROUTES, METER_FLAGS, PAYG_ROUTE_IDS, ROUTES, clampPercent, clock, compactTail, expiry, isRecord,
  isSubscriptionMeterEntry, linesDown, meterIsExhausted, meterModel, meterPriority, modeText, money,
  pickedText, remainingText, routeFields, routeLine, routeSimulated, summarizeFolded, tightestRow, waitReasonText,
  type MeterModel, type Reading, type RouteFields, type RouteView, type Tone,
} from './panel-meters.ts'
import {
  ACTIVE_STATES, BATCH_UNCONFIRMED, CAPABILITY_NAMES, FOLDERS_SCOPE, JOB_PREVIEW, JOB_STATES, LIVE_SCOPE,
  PARALLEL_LIMIT, QUICK_ALIASES, acceptBlockReason, aliasProblem, anyOf, batchOutcome, batchOutcomeNotice,
  canInterruptRead, cancelFeedback, cleanableWorkerCount, cleanupText, connectionChip,
  disconnectGuidanceModel, enableBlockReason, endedLink, formatGrantSession, formatRememberedTime,
  hasNextReview, heldUsage, humanSessionName, inWorker, isHostDiagnostics, isLiveModel, isSimulated,
  jobMeta, jobReason, jobWaitLine, linkKey, maySend, normalizeCode, parallelChoices, parallelLabel,
  parallelNow, parallelOf, parallelUpTo, placeOf, projectJobs, pruneBatchReview, rememberGrantKey,
  rememberIneligibleText, reviewBlocked, reviewLifted, sameReasonAbove, startedText, stillAllowedActions,
  stopConfirmed, taskEndpoint, taskLoad, urgency, workerAccess,
  type BatchReview, type BatchReviewTarget, type BridgeJob, type BridgeView, type Cancel, type CopyResult,
  type DisconnectCause, type DisconnectGuidanceInput, type Disclosure, type HostDiagnostics,
  type JobAction, type JobMeta, type Notice, type PanelAction, type SubagentSummary,
} from './panel-jobs.ts'
export { UNCONFIRMED, describeError, notSaved } from './panel-errors.ts'
export { pickedText, waitReasonText, waitText } from './panel-meters.ts'
export {
  PARALLEL_LIMIT, bridgeStatusSummary, parallelChoices, parallelLabel, parallelNow, parallelUpTo, taskLoad,
  type BridgeJob, type BridgeView, type HostCapability, type HostDiagnostics, type JobTrace, type PanelAction,
  type SubagentSummary, type TraceStep,
} from './panel-jobs.ts'
import type { RememberView, WorkerOriginView } from './remote.ts'

type Props = {
  view: BridgeView
  send: (a: PanelAction) => Promise<BridgeView>
  close: (restoreFocus?: boolean) => void
  /**
   * The controller's last automatic refresh failed (already in words). `view` is then the
   * last state the host confirmed, and the panel says so instead of presenting it as current.
   */
  refreshError?: string
  /** DSH's own way to show another session (work sessions the bridge opened); absent when the host has none. */
  openSession?: (sessionId: string) => boolean
  /** Open DSH's Settings → Models page directly when no subscription account is configured yet. */
  openSettings?: () => boolean | Promise<boolean>
  /** Resolve a DSH session's human title from the client session catalog so raw session UUIDs stay hidden. */
  sessionTitle?: (sessionId: string) => string | undefined
  /** Read direct subagent counts for a session from the client session catalog. */
  subagentsOf?: (sessionId: string) => SubagentSummary | undefined
}

/** The controller retired a manual read because a newer request took its place. */
export class ReadDiscardedError extends Error {
  readonly code = 'harness-bridge/read-discarded'
  constructor() {
    super('本次读取已结束。')
    this.name = 'ReadDiscardedError'
  }
}

type Job = BridgeJob
type PanelNotice = Notice & { en?: string }
type Plan = {
  action: string
  actionEn?: string
  done: string | ((v: BridgeView) => string)
  doneEn?: string | ((v: BridgeView) => string)
  check?: (v: BridgeView) => boolean
}
/** Any React event: its native event tells a person's own input from a script's. */
type Gesture = { nativeEvent: Event }
type ManageConfirm = 'revoke' | 'disable'
type RememberStep = 'idle' | 'remember' | 'permission' | 'switch' | 'revoke' | 'clear-unreadable'

function renderNotice(notice: PanelNotice, locale: UiLocale): string {
  return locale === 'en' ? (notice.en ?? localize(notice.text, locale)) : notice.text
}

function joinAnyOf(items: readonly string[], locale: UiLocale): string {
  if (locale !== 'en') return anyOf(items)
  const translated = items.map(item => localize(item, 'en'))
  if (translated.length < 2) return translated.join('')
  if (translated.length === 2) return `${translated[0]} or ${translated[1]}`
  return `${translated.slice(0, -1).join(', ')}, or ${translated[translated.length - 1]}`
}

export function BridgePanel({ view, send, close, refreshError, openSession, openSettings, sessionTitle, subagentsOf }: Props) {
  // All local state (drafts, typed codes, feedback, in-flight flags) belongs to one
  // session: another session id remounts the panel, so nothing carries over.
  if (!view.sessionId) return <EmptyPanel close={close} />
  if (!view.enabled && view.workerOf) {
    return (
      <WorkerSessionPanel key={view.sessionId} view={view} workerOf={view.workerOf}
        send={send} close={close} refreshError={refreshError} openSession={openSession} sessionTitle={sessionTitle} />
    )
  }
  return <SessionPanel key={view.sessionId} view={view} send={send} close={close} refreshError={refreshError}
    openSession={openSession} openSettings={openSettings} sessionTitle={sessionTitle} subagentsOf={subagentsOf} />
}

function WorkerSessionPanel({ view, workerOf, send, close, refreshError, openSession, sessionTitle }: Props & { workerOf: WorkerOriginView }) {
  const locale = useSyncExternalStore(subscribeUiLocale, getUiLocale, getUiLocale)
  const titleId = useId()
  const reviewRef = useId()
  const [running, setRunning] = useState<string | null>(null)
  const [notice, setNotice] = useState<PanelNotice | null>(null)
  const [reviewTarget, setReviewTarget] = useState<string>()
  const [scripted, setScripted] = useState(false)
  const cancelRef = useRef<HTMLButtonElement>(null)
  const openerRef = useRef<HTMLButtonElement>(null)
  const wasConfirming = useRef(false)
  const panelRef = useRef<HTMLElement>(null)
  const live = view.simulation === false
  const locked = running !== null
  const mainName = humanSessionName(workerOf.mainTitle, workerOf.mainSessionId, sessionTitle)
  const pendingId = workerOf.pendingReviewJobId
  const backgroundActive = workerOf.backgroundActive === true
  const confirmReview = !!reviewTarget && reviewTarget === pendingId && !backgroundActive && !view.busy
  if (reviewTarget && !confirmReview) setReviewTarget(undefined)

  useEffect(() => {
    const prev = wasConfirming.current
    wasConfirming.current = confirmReview
    if (confirmReview) cancelRef.current?.focus()
    else if (prev && focusLost()) {
      if (openerRef.current !== null && !openerRef.current.disabled) openerRef.current.focus()
      else panelRef.current?.focus({ preventScroll: true })
    }
  }, [confirmReview])

  const chip: { label: string; tone: Tone } = pendingId
    ? { label: t('等你处理 · 1 笔待核实', 'Action needed · 1 to review', locale), tone: 'warn' }
    : workerOf.state === 'owner'
      ? { label: t('已由你接手', 'Taken over by you', locale), tone: 'muted' }
      : workerOf.state === 'released'
        ? { label: t('已收起的工作会话', 'Archived work session', locale), tone: 'muted' }
        : { label: t('T3 工作会话', 'T3 work session', locale), tone: 'ok' }

  async function reconcileHere(id: string) {
    setReviewTarget(undefined)
    setRunning('reconcile')
    setNotice({ tone: 'info', text: '正在解除会话暂停…', en: 'Resuming session…' })
    try {
      setNotice(reviewLifted(await send({ kind: 'reconcile', id }), view, id)
        ? {
            tone: 'ok',
            text: '已解除这个工作会话的暂停，原任务不会自动重发。',
            en: 'Resumed this work session. The original task will not auto-resend.',
          }
        : {
            tone: 'err',
            text: `解除会话暂停：${UNCONFIRMED}。`,
            en: `Resume session: ${localize(UNCONFIRMED, 'en')}.`,
          })
    } catch (error) {
      const err = describeError(error)
      setNotice({
        tone: 'err',
        text: `解除会话暂停：${err}。`,
        en: `Resume session: ${localize(err, 'en')}.`,
      })
    } finally {
      setRunning(null)
    }
  }

  function backToMain() {
    if (!openSession) return
    if (openSession(workerOf.mainSessionId)) close(false)
    else setNotice({
      tone: 'err',
      text: '没能切回主会话，请在 DSH 左侧会话列表里打开它。',
      en: 'Could not switch back to the main session. Open it from the DSH session list on the left.',
    })
  }

  function onKeyDown(e: KeyboardEvent<HTMLElement>) {
    if (isImeKey(e)) return
    if (e.key === 'Escape' && confirmReview) {
      e.preventDefault()
      e.stopPropagation()
      if (!e.repeat) setReviewTarget(undefined)
    }
  }

  return (
    <section ref={panelRef} className="hb-panel" tabIndex={-1} lang={locale === 'en' ? 'en' : 'zh-CN'} aria-labelledby={titleId} aria-busy={locked} onKeyDown={onKeyDown}>
      <Header titleId={titleId} close={close} locale={locale} status={
        <div className="hb-status hb-snapshot">
          <Chip tone={chip.tone}>{chip.label}</Chip>
          <span className="hb-status-meta">{t('属于主会话', 'Belongs to main session', locale)}</span>
        </div>
      } />
      {(refreshError || notice) && (
        <div className="hb-flash">
          <div className="hb-feedback" aria-live="polite">
            {refreshError && <p className="hb-notice hb-tone--err" role="alert">{t('刷新失败：', 'Refresh failed: ', locale)}{localize(describeError(refreshError), locale)}{t('。', '.', locale)}</p>}
            {notice && <p className={`hb-notice hb-tone--${notice.tone}`} role={notice.tone === 'err' ? 'alert' : undefined}>{renderNotice(notice, locale)}</p>}
          </div>
        </div>
      )}
      <div className="hb-body">
        <div className="hb-worker-origin" data-hb-worker-origin={workerOf.mainSessionId}>
          <p className="hb-text">
            {locale === 'en' ? (
              <>
                This work session belongs to main session{mainName && <> <strong className="hb-strong">{mainName}</strong></>}.{' '}
                {workerOf.state === 'owner'
                  ? 'You have already sent a message here, so T3 will no longer dispatch into it. It cannot be handed back to T3—let T3 open a new work session for future tasks.'
                  : 'Once you send a message here, the session becomes yours and T3 will stop dispatching into it.'}
              </>
            ) : (
              <>
                这个工作会话属于主会话{mainName && <> <strong className="hb-strong">{mainName}</strong></>}。
                {workerOf.state === 'owner'
                  ? '你已在这里发过消息，T3 不会再往里派活。这个会话不能再交回 T3，要派新活让 T3 另开一个会话就行。'
                  : '你在这里发消息后，会话归你使用，T3 不再派入。'}
              </>
            )}
          </p>
          <div className="hb-actions">
            {openSession && (
              <button type="button" className="hb-btn hb-btn--primary" disabled={locked} onClick={backToMain}>
                {t('回到主会话', 'Back to main session', locale)}
              </button>
            )}
            {pendingId && !confirmReview && (
              <button ref={openerRef} type="button" className="hb-btn" disabled={locked || backgroundActive || view.busy}
                title={t('只解除暂停，不会重新发送原任务', 'Only lifts the pause; will not resend the original task', locale)} onClick={() => setReviewTarget(pendingId)}>
                {t('已停止，继续会话…', 'Stopped, resume session…', locale)}
              </button>
            )}
          </div>
          {pendingId && (
            <p className="hb-banner hb-tone--warn">
              {backgroundActive
                ? locale === 'en'
                  ? <><strong className="hb-strong">Background subagent still running.</strong> Wait until it stops before resuming; do not resend.</>
                  : <><strong className="hb-strong">后台子任务还在运行。</strong>停下后才能继续，不要重发。</>
                : view.busy
                  ? t('这个工作会话还在忙，请等本轮结束后再核实，不要重发。', 'This work session is still busy. Wait for the current turn to finish before reviewing; do not resend.', locale)
                  : locale === 'en'
                    ? <><strong className="hb-strong">This task's outcome is still unclear.</strong> Verify in the conversation that it has stopped; do not resend.</>
                    : <><strong className="hb-strong">这笔任务的结果还不清楚。</strong>请先在当前对话确认它是否已停止，不要重发。</>}
            </p>
          )}
          {pendingId && confirmReview && (
            <div className="hb-manage-confirm" role="group" aria-describedby={reviewRef}>
              <p className="hb-hint" id={reviewRef}>
                {t('确认任务', 'Confirm task', locale)}{' '}
                <code className="hb-mono" title={pendingId}>
                  {pendingId.length > 12 ? <>{pendingId.slice(0, 8)}<span className="hb-job-id-rest">{pendingId.slice(8)}</span></> : pendingId}
                </code>
                {' '}{t('已停止？只解除暂停，不会重发原任务。', 'has stopped? This only lifts the pause and will not resend the original task.', locale)}
              </p>
              <div className="hb-actions">
                <button ref={cancelRef} type="button" className="hb-btn" disabled={locked} onClick={() => setReviewTarget(undefined)}>{t('取消', 'Cancel', locale)}</button>
                <button type="button" className="hb-btn hb-btn--primary" disabled={locked || backgroundActive} onClick={e => {
                  if (live && !byPerson(e)) {
                    setScripted(true)
                    setReviewTarget(undefined)
                    return
                  }
                  setScripted(false)
                  void reconcileHere(pendingId)
                }}>{t('我看过了，已停止', 'Verified, it stopped', locale)}</button>
              </div>
            </div>
          )}
          {scripted && <p className="hb-error-text" role="alert">{t('只有你亲手点击才能解除暂停。', 'Only a manual click by you can lift the pause.', locale)}</p>}
          {!openSession && (
            <p className="hb-hint">
              {locale === 'en'
                ? <>Switch back to the main session{mainName ? ` "${mainName}"` : ''} from the DSH session list on the left.</>
                : <>可在 DSH 左侧会话列表切回主会话{mainName && `「${mainName}」`}。</>}
            </p>
          )}
        </div>
      </div>
      <footer className="hb-footer">
        <button type="button" className="hb-btn hb-footer-close" onClick={() => close()}>{t('关闭', 'Close', locale)}</button>
      </footer>
    </section>
  )
}

function EmptyPanel({ close }: { close: () => void }) {
  const locale = useSyncExternalStore(subscribeUiLocale, getUiLocale, getUiLocale)
  const titleId = useId()
  return (
    <section className="hb-panel" data-hb="panel" lang={locale === 'en' ? 'en' : 'zh-CN'} aria-labelledby={titleId}>
      <Header titleId={titleId} close={close} locale={locale} />
      <div className="hb-body" data-hb="body">
        <p className="hb-empty">{t('没有当前会话。打开一个 DSH 会话后再使用桥接。', 'No active session. Open a DSH conversation to use the bridge.', locale)}</p>
      </div>
    </section>
  )
}

function SessionPanel({ view, send, close, refreshError, openSession, openSettings, sessionTitle, subagentsOf }: Props) {
  const locale = useSyncExternalStore(subscribeUiLocale, getUiLocale, getUiLocale)
  const titleId = useId()
  const batchHintId = useId()
  const manageId = useId()
  const panel = useRef<HTMLElement>(null)
  const [narrowPanel, setNarrowPanel] = useState(() =>
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(max-width: 400px)').matches
      : false,
  )
  // Promote 管理连接 to a full in-panel sub-page on narrow (<=600px, covering 544/360) or short windows.
  const [manageAsPage, setManageAsPage] = useState(() =>
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(max-width: 600px), (max-height: 520px)').matches
      : false,
  )
  useLayoutEffect(() => {
    const el = panel.current
    if (!el) return
    const mqPage = typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(max-width: 600px), (max-height: 520px)')
      : null
    const update = () => {
      const w = el.getBoundingClientRect().width
      if (w > 0) setNarrowPanel(w <= 400)
      setManageAsPage(Boolean(mqPage?.matches) || (w > 0 && w <= 400))
    }
    update()
    const cleanups: (() => void)[] = []
    if (typeof ResizeObserver !== 'undefined') {
      const ro = new ResizeObserver(update)
      ro.observe(el)
      cleanups.push(() => ro.disconnect())
    }
    if (mqPage) {
      mqPage.addEventListener?.('change', update)
      cleanups.push(() => mqPage.removeEventListener?.('change', update))
    }
    if (typeof window !== 'undefined' && typeof window.matchMedia === 'function' && typeof ResizeObserver === 'undefined') {
      const mq = window.matchMedia('(max-width: 400px)')
      const onChange = () => setNarrowPanel(mq.matches)
      mq.addEventListener?.('change', onChange)
      cleanups.push(() => mq.removeEventListener?.('change', onChange))
    }
    return () => { for (const fn of cleanups) fn() }
  }, [])
  const live = view.simulation === false
  const host = isHostDiagnostics(view.host) ? view.host : undefined
  const [running, setRunning] = useState<string | null>(null)
  const inflight = useRef<{ read: boolean } | null>(null)
  const manualDisconnect = useRef(false)
  /** After a management action closes its region, focus goes back to the footer. */
  const refocus = useRef(false)
  const manageToggle = useRef<HTMLButtonElement>(null)
  const manageBackRef = useRef<HTMLButtonElement>(null)
  const footerClose = useRef<HTMLButtonElement>(null)
  const wasManagePage = useRef(false)
  const [notice, setNotice] = useState<PanelNotice | null>(null)
  const [readSeq, setReadSeq] = useState(0)
  const [cancels, setCancels] = useState<ReadonlyMap<string, Cancel>>(() => new Map())
  const [confirming, setConfirming] = useState<JobAction | null>(null)
  const [batchConfirm, setBatchConfirm] = useState<BatchReview | null>(null)
  const [unconfirmedView, setUnconfirmedView] = useState<BridgeView | null>(null)
  const [failedCleanupView, setFailedCleanupView] = useState<BridgeView | null>(null)
  if (failedCleanupView && failedCleanupView !== view) {
    setFailedCleanupView(null)
    if (view.remembered && !view.remember?.cleanupPending && notice?.text === DEVICE_CLEANUP + '。') setNotice(null)
  }
  const [batchScripted, setBatchScripted] = useState(false)
  const batchCancelRef = useRef<HTMLButtonElement>(null)
  const batchTriggerRef = useRef<HTMLButtonElement>(null)
  const shownBatchConfirm = useRef(false)
  const [manageConfirm, setManageConfirm] = useState<ManageConfirm | null>(null)
  const manageCancelRef = useRef<HTMLButtonElement>(null)
  const revokeBtnRef = useRef<HTMLButtonElement>(null)
  const disableBtnRef = useRef<HTMLButtonElement>(null)
  const shownManageConfirm = useRef<ManageConfirm | null>(null)
  const hostDetailsRef = useRef<HTMLDetailsElement>(null)
  const [manageOpen, setManageOpen] = useState(false)
  const [rememberStep, setRememberStep] = useState<RememberStep>('idle')
  const [showAll, setShowAll] = useState(false)
  const parallel = parallelOf(view)
  /** Tasks waiting for a work session fold into one line until the owner opens it. */
  const [showQueue, setShowQueue] = useState(false)
  const queueToggleRef = useRef<HTMLButtonElement>(null)
  const queueFocusRef = useRef<'expanded' | 'collapsed' | null>(null)
  /** Anchor active jobs to first-seen order so 2s heartbeats never shuffle rows under keyboard focus. */
  const seenActive = useRef<Map<string, number>>(new Map())
  /** Track waiting reasons without seconds so screen readers announce transitions once instead of every 2s poll. */
  const prevWaits = useRef<Map<string, string> | null>(null)
  const [waitAnnouncement, setWaitAnnouncement] = useState('')
  /** The owner's change while the host has not answered; the host's value otherwise. */
  const [parallelDraft, setParallelDraft] = useState<{ enabled: boolean; max: number } | null>(null)
  const [parallelError, setParallelError] = useState<string | null>(null)
  const [foldersDraft, setFoldersDraft] = useState<boolean | null>(null)
  const [foldersError, setFoldersError] = useState<string | null>(null)
  const [cleanupAsk, setCleanupAsk] = useState(false)
  const cleanupToggleRef = useRef<HTMLButtonElement>(null)
  const cleanupCancelRef = useRef<HTMLButtonElement>(null)
  const shownCleanupAsk = useRef(false)
  /** Shown once after the upgrade that brought parallel tasks, until dismissed. */
  const [intro, setIntro] = useState(() => parallel?.enabled === true && !introSeen())
  useEffect(() => { if (intro) markIntroSeen() }, [intro])
  const [find, setFind] = useState<string | null>(null)
  const [findText, setFindText] = useState('')
  const findButton = useRef<HTMLButtonElement>(null)
  const findInput = useRef<HTMLInputElement>(null)
  const findComposing = useRef(false)
  const focusTrack = useRef<{ inPanel: boolean; row: HTMLElement | null }>({ inPanel: false, row: null })
  const finding = find !== null
  useEffect(() => {
    if (finding) findInput.current?.focus()
  }, [finding])
  function openFind() {
    setFind('')
    setFindText('')
  }
  function closeFind() {
    findComposing.current = false
    setFind(null)
    setFindText('')
    // A refresh can shorten the history while the find input is open.
    if (shown.length > JOB_PREVIEW) findButton.current?.focus()
    else panel.current?.focus({ preventScroll: true })
  }
  const [focusedJob, setFocusedJob] = useState<string>()
  const [openTraces, setOpenTraces] = useState<readonly string[]>([])
  // Open details stay open across refreshes: only the owner opens or closes them.
  const [disclosed, setDisclosed] = useState<Readonly<Record<Disclosure, boolean>>>(() => ({
    details: false, host: host !== undefined && !host.flashAvailable, rules: false,
  }))
  // When the shown state arrived from the host; a newer view replaces it, a failed refresh does not.
  const [received, setReceived] = useState(() => ({ view, at: Date.now(), usage: heldUsage(view, host) }))
  if (received.view !== view) setReceived({ view, at: Date.now(), usage: heldUsage(view, host, received.usage) })
  // Keep manual refresh feedback tied to the snapshot, not to the whole session.
  const [readResult, setReadResult] = useState<{ view: BridgeView; error?: string } | null>(null)
  // A new pairing request starts clean: no feedback or open confirmation carries into it.
  const requestId = view.pending?.id
  const [seenRequest, setSeenRequest] = useState(requestId)
  if (requestId !== undefined && requestId !== seenRequest) {
    setSeenRequest(requestId)
    setNotice(null)
    setConfirming(null)
    setBatchConfirm(null)
    setManageConfirm(null)
    setRememberStep('idle')
  }
  const grantKey = rememberGrantKey(view.remember)
  const [seenGrantKey, setSeenGrantKey] = useState(grantKey)
  if (seenGrantKey !== grantKey) {
    setSeenGrantKey(grantKey)
    if (rememberStep !== 'idle') setRememberStep('idle')
  }
  const [seenManageOpen, setSeenManageOpen] = useState(manageOpen)
  if (seenManageOpen !== manageOpen) {
    setSeenManageOpen(manageOpen)
    if (rememberStep !== 'idle') setRememberStep('idle')
  }
  // Disabled from anywhere: nothing is left to manage, and it must not reopen by itself later.
  if (!view.enabled && manageOpen) setManageOpen(false)
  if ((!view.enabled || !manageOpen) && manageConfirm !== null) setManageConfirm(null)
  if (!view.enabled && batchConfirm !== null) setBatchConfirm(null)
  if (unconfirmedView && view !== unconfirmedView) {
    setUnconfirmedView(null)
    if (notice === BATCH_UNCONFIRMED) setNotice(null)
  }

  useEffect(() => {
    const inPage = view.enabled && manageOpen && manageAsPage
    const was = wasManagePage.current
    wasManagePage.current = inPage
    if (inPage) manageBackRef.current?.focus({ preventScroll: true })
    else if (was && focusLost()) (manageToggle.current ?? footerClose.current)?.focus({ preventScroll: true })
  }, [view.enabled, manageOpen, manageAsPage])

  useEffect(() => {
    if (!refocus.current) return
    refocus.current = false
    if (focusLost()) (manageToggle.current ?? footerClose.current)?.focus()
  })

  // Move focus cleanly after queue expand/collapse unmounts the clicked button.
  useEffect(() => {
    const action = queueFocusRef.current
    if (action === null) return
    queueFocusRef.current = null
    if (action === 'expanded') {
      const firstQueued = jobsSection.current?.querySelector<HTMLElement>('li.hb-job[data-hb-queued="true"]:not([hidden])')
      ;(firstQueued ?? queueToggleRef.current ?? panel.current)?.focus({ preventScroll: true })
    } else {
      ;(queueToggleRef.current ?? panel.current)?.focus({ preventScroll: true })
    }
  }, [showQueue])

  // Announce waiting-reason transitions once (without seconds) rather than on every 2s poll.
  useEffect(() => {
    const next = new Map<string, string>()
    for (const job of Array.isArray(view.jobs) ? view.jobs : []) {
      if (job.state === 'running' || job.state === 'queued') {
        const reason = waitReasonText(job.waiting)
        if (reason !== '') next.set(job.id, reason)
      }
    }
    const prev = prevWaits.current
    prevWaits.current = next
    if (prev === null) return
    for (const [id, reason] of next) {
      if (prev.get(id) !== reason) {
        setWaitAnnouncement(reason)
        return
      }
    }
  }, [view.jobs])

  useEffect(() => {
    const prev = shownManageConfirm.current
    shownManageConfirm.current = manageConfirm
    if (manageConfirm !== null) manageCancelRef.current?.focus()
    else if (prev !== null && focusLost()) {
      const opener = prev === 'revoke' ? revokeBtnRef.current : disableBtnRef.current
      if (opener !== null && !opener.disabled) opener.focus()
      else manageToggle.current?.focus()
    }
  }, [manageConfirm])

  useEffect(() => {
    const wasOpen = shownBatchConfirm.current
    shownBatchConfirm.current = batchConfirm !== null
    if (batchConfirm !== null && running === null && (!wasOpen || focusLost() || document.activeElement?.matches(':disabled'))) {
      batchCancelRef.current?.focus()
    } else if (batchConfirm === null && wasOpen && focusLost()) {
      if (batchTriggerRef.current !== null && !batchTriggerRef.current.disabled) batchTriggerRef.current.focus()
      else panel.current?.focus({ preventScroll: true })
    }
  }, [batchConfirm, running])

  useEffect(() => {
    const wasOpen = shownCleanupAsk.current
    shownCleanupAsk.current = cleanupAsk
    if (cleanupAsk) cleanupCancelRef.current?.focus()
    else if (wasOpen && (focusLost() || document.activeElement === panel.current)) {
      if (cleanupToggleRef.current !== null && !cleanupToggleRef.current.disabled) cleanupToggleRef.current.focus()
      else panel.current?.focus({ preventScroll: true })
    }
  }, [cleanupAsk])

  // Recover focus if a 2s refresh unmounted or hid a focused control inside this panel.
  // Never steal focus when the user's focus is elsewhere or outside this panel.
  useEffect(() => {
    const root = panel.current
    if (!root) return
    const active = document.activeElement
    const hiddenActive = active instanceof HTMLElement && root.contains(active) && active.closest('[hidden]') !== null
    if (active instanceof HTMLElement && root.contains(active) && !hiddenActive) {
      focusTrack.current = { inPanel: true, row: active.closest<HTMLElement>('li.hb-job') }
      return
    }
    if (!focusTrack.current.inPanel) return
    if (!focusLost() && !hiddenActive) {
      focusTrack.current = { inPanel: false, row: null }
      return
    }
    const target = rowFallbackButton(focusTrack.current.row) ?? root
    target.focus({ preventScroll: true })
    focusTrack.current = { inPanel: true, row: target.closest<HTMLElement>('li.hb-job') }
  })

  const locked = running !== null
  const remembered = view.remembered === true
  const manualActive = !!view.sessionLinks && view.sessionLinks.manual !== 'off'
  const manualWithGrant = manualActive && remembered
  const legacyRevoke = remembered && !view.remember && !view.sessionLinks
  const canSend = maySend(view)
  const lastRead = readResult?.view === view ? readResult : null
  const readError = refreshError ?? lastRead?.error
  const stale = readError !== undefined
  const refreshing = running === 'read'
  const writing = locked && !refreshing
  const now = Date.now()
  // An enabled live host always asks the loaded subscription service for a
  // route projection. Unload/disable are distinct from that read failing.
  const usageReadFailed = live && view.enabled && host?.flashAvailable === true && view.route === undefined
  const showUsage = view.route !== undefined || usageReadFailed
  const {
    byTime, shown, queuedJobs, workerShown, matches, queueFolded, listed, preview, folded,
  } = projectJobs({
    view, parallel, find, showQueue, showAll, focusedJob, confirmingId: confirming?.id, openTraces, traceErrorLabel,
  })
  function toggleHistory() {
    if (folded.size > 0) { setShowAll(true); return }
    setShowAll(false)
    setFocusedJob(undefined)
    setOpenTraces([])
  }
  const latestJob = byTime[0]
  const lastSuccess = byTime.find(job => job.state === 'completed')
  const lastEndpoint = lastSuccess && taskEndpoint(lastSuccess)
  const activeCount = byTime.filter(job => ACTIVE_STATES.has(job.state)).length
  const unfinished = !view.connected && activeCount > 0
  const needsReview = byTime.some(job => job.state === 'uncertain' && job.needsReview === true)
  const flashMissing = host !== undefined && host.flashAvailable === false
  const reconnectWhileBusy = view.enabled && view.busy && view.reason === 'busy'
  const reasonCode = normalizeReasonCode(view.reason ?? '')
  const down = linesDown(view, now)
  const unconfigured = down?.kind === 'unconfigured'
  const parallelActive = Boolean(workerAccess(view) && parallel?.enabled && parallel.available !== false)
  const foldersActive = Boolean(parallelActive && parallel?.folders)
  const canParallelDispatch = Boolean(
    parallelActive && (parallel?.effective === undefined || parallel.effective > 0),
  )
  // Header carries the load whenever the bridge is active and usable, even for a single running task.
  const canShowLoad = (view.connected || remembered) && !needsReview
    && !(canSend && down && down.kind !== 'official')
    && (view.available || reconnectWhileBusy) && (activeCount > 0 || (parallel !== undefined && (parallel.running > 0 || parallel.queued > 0 || (parallel.stopping ?? 0) > 0)))
  const load = canShowLoad ? taskLoad(view) : []
  const activity = [
    needsReview && t('有待核实任务', 'Tasks need review', locale),
    activeCount > 0 && !load.length && t(`${activeCount} 个进行中`, `${activeCount} active`, locale),
  ].filter(Boolean).join(' · ')
  const jobsSection = useRef<HTMLElement>(null)
  const usageSection = useRef<HTMLElement>(null)
  function jumpToCurrent() {
    focusAndScroll(jobsSection.current?.querySelector<HTMLElement>('.hb-job:not([hidden])'))
  }
  // Show the jump only while its task is out of view. Without an observer it always shows.
  const firstShown = shown.find(job => !folded.has(job.id))?.id
  const [firstInView, setFirstInView] = useState(false)
  useEffect(() => {
    const row = jobsSection.current?.querySelector<HTMLElement>('.hb-job:not([hidden])')
    if (!row || typeof IntersectionObserver === 'undefined') { setFirstInView(false); return }
    const watch = new IntersectionObserver(([entry]) => setFirstInView(entry !== undefined && entry.intersectionRatio > 0.98),
      { threshold: [0, 0.5, 0.99, 1] })
    watch.observe(row)
    return () => watch.disconnect()
  }, [firstShown])

  // Track within-mount connected -> disconnected transitions to distinguish
  // manual disconnect, expiry, clean post-task exit and unexpected drop. The Host's
  // end-of-link note outlives the panel: a reopened panel starts from it.
  const ended = endedLink(view)
  const endedKey = linkKey(ended)
  const [connTrack, setConnTrack] = useState<{
    prev: boolean
    ever: boolean
    lastExpiresAt?: number
    cause: DisconnectCause
    /** The end-of-link note already accounted for, so a newer one is never missed. */
    link?: string
  }>(() => ({
    prev: view.connected, ever: view.connected, lastExpiresAt: remembered ? undefined : view.expiresAt,
    cause: ended?.reason ?? null, link: endedKey,
  }))

  const trackedExpiry = remembered ? undefined : view.expiresAt
  if (view.connected !== connTrack.prev || (view.connected && trackedExpiry !== connTrack.lastExpiresAt)) {
    if (view.connected) {
      manualDisconnect.current = false
      setConnTrack({ prev: true, ever: true, lastExpiresAt: trackedExpiry, cause: null })
    } else {
      const expired = !remembered && connTrack.lastExpiresAt !== undefined && now >= connTrack.lastExpiresAt
      const endedCleanly = !unfinished && latestJob?.state === 'completed'
      // What this panel did comes first, then what the Host reports, then what the panel saw.
      const cause: DisconnectCause = manualDisconnect.current ? 'manual'
        : ended ? ended.reason
        : expired ? 'expired'
        : endedCleanly ? 'ended-after-complete'
        : 'dropped'
      manualDisconnect.current = false
      setConnTrack({ prev: false, ever: connTrack.ever, lastExpiresAt: undefined, cause, link: endedKey })
    }
  } else if (ended !== undefined && endedKey !== connTrack.link) {
    // A connection began and ended between two reads: the Host's note is the newer account.
    setConnTrack({ ...connTrack, ever: true, cause: ended.reason, link: endedKey })
  }

  async function run(key: string, action: PanelAction, start?: () => void): Promise<BridgeView | string | null> {
    if (inflight.current && !(inflight.current.read && canInterruptRead(action))) return null
    const operation = { read: action.kind === 'read' }
    inflight.current = operation
    // A local change of binding closes the outstanding list. Its own result
    // takes precedence over the notice for an externally changed binding.
    if (action.kind === 'disable' || action.kind === 'forgetDevice' || action.kind === 'clear-revoked' || action.kind === 'remember'
      || action.kind === 'disconnect' || action.kind === 'disconnect-manual') setBatchConfirm(null)
    setRunning(key)
    try {
      start?.()
      const result = await send(action)
      return inflight.current === operation ? result : null
    } catch (error) {
      // Only the controller's own class: the same words or code from the host are a real failure.
      if (operation.read && error instanceof ReadDiscardedError) return null
      return inflight.current === operation ? describeError(error) : null
    } finally {
      // A retired read can finish while another read or write owns this slot.
      if (inflight.current === operation) {
        inflight.current = null
        setRunning(null)
      }
    }
  }

  async function refreshStatus(force = false) {
    const before = notice
    const action: PanelAction = force && view.simulation === false && view.route?.officialBalanceServesT3 !== undefined
      ? { kind: 'read', refresh: true }
      : { kind: 'read' }
    // A retry does not make the last failed snapshot current again.
    const result = await run('read', action)
    if (result === null) return
    if (typeof result !== 'string') {
      if (unconfirmedView) setUnconfirmedView(null)
      // Drop stale non-error notices (e.g. copy toasts) on a fresh read; keep errors and any notice raised since.
      if (before && before.tone !== 'err') setNotice(current => current === before ? null : current)
      setReadSeq(seq => seq + 1)
    }
    setReadResult(typeof result === 'string' ? { view, error: result } : { view: result })
  }

  async function perform(key: string, action: PanelAction, plan: Plan) {
    const enVerb = plan.actionEn ?? localize(plan.action, 'en')
    const result = await run(key, action, () => {
      setNotice({ tone: 'info', text: `正在${plan.action}…`, en: `${enVerb}…` })
    })
    if (result === null) return
    if (typeof result === 'string') {
      if (result === DEVICE_CLEANUP) {
        setFailedCleanupView(view)
        setNotice({ tone: 'err', text: result + '。' })
        void refreshStatus()
      } else {
        setNotice({
          tone: 'err',
          text: `${plan.action}：${result}。`,
          en: `${enVerb}: ${localize(result, 'en')}.`,
        })
      }
    } else if (action.kind === 'reconcile' && hasNextReview(result, view, action.id)) {
      setNotice({
        tone: 'warn',
        text: '这个会话另有任务待核实，仍暂停接收新任务。请到会话中逐笔核对。',
        en: 'Another task in this session still needs review; new tasks remain paused. Check each one in the conversation.',
      })
    } else if (!plan.check || plan.check(result)) {
      const disconnect = action.kind === 'disconnect' || action.kind === 'disconnect-manual'
      if (disconnect && !result.connected) {
        manualDisconnect.current = true
        // The Host's note on this very disconnect ("revoked") must not replace "manual" afterwards.
        const note = linkKey(endedLink(result))
        setConnTrack(prev => ({
          prev: false, ever: prev.ever || view.connected, lastExpiresAt: undefined, cause: 'manual', link: note ?? prev.link,
        }))
      }
      if (disconnect || action.kind === 'disable') {
        // The region the action sat in closes; its buttons must not shift under a second click.
        setManageOpen(false)
        refocus.current = true
      }
      setNotice({
        tone: 'ok',
        text: typeof plan.done === 'function' ? plan.done(result) : plan.done,
        en: plan.doneEn !== undefined ? (typeof plan.doneEn === 'function' ? plan.doneEn(result) : plan.doneEn) : undefined,
      })
    } else {
      setNotice({
        tone: 'err',
        text: `${plan.action}：${UNCONFIRMED}。`,
        en: `${enVerb}: ${localize(UNCONFIRMED, 'en')}.`,
      })
    }
  }

  async function cleanupWorkers() {
    setCleanupAsk(false)
    const result = await run('workers-cleanup', { kind: 'workers-cleanup' })
    if (result === null) return
    if (typeof result === 'string') {
      setNotice({ tone: 'err', text: `清理会话：${result}。`, en: `Archive sessions: ${localize(result, 'en')}.` })
      return
    }
    setNotice({ tone: 'ok', text: cleanupText((result as { cleanup?: unknown }).cleanup) })
  }

  async function changeParallel(next: { enabled: boolean; max: number }) {
    if (!parallel) return
    setParallelError(null)
    setParallelDraft(next)
    const result = await run('parallel', { kind: 'parallel', ...next })
    setParallelDraft(null)
    if (result === null) return
    if (typeof result === 'string') {
      setParallelError(notSaved(result))
      return
    }
    const got = parallelOf(result)
    if (!got || got.enabled !== next.enabled || (next.enabled && got.max !== next.max)) {
      setParallelError(notSaved('DSH 没有确认这次改动'))
      return
    }
    setNotice({
      tone: 'ok',
      text: !next.enabled ? '已关闭同时派多笔。在跑的会做完，不再新建会话。'
        : !parallel.enabled ? `已打开：T3 ${parallelUpTo(next.max)}。`
        : next.max >= PARALLEL_LIMIT ? '上限改成不限，自动跟订阅名额。' : `上限改成 ${next.max} 个工作会话。`,
      en: !next.enabled ? 'Parallel dispatch turned off. Running tasks will finish; no new work sessions will open.'
        : !parallel.enabled ? `Enabled: T3 can use ${localize(parallelUpTo(next.max), 'en')}.`
        : next.max >= PARALLEL_LIMIT ? 'Limit set to unlimited (auto-scaling with subscription quota).' : `Limit updated to ${next.max} work sessions.`,
    })
  }

  async function changeFolders(enabled: boolean) {
    setFoldersError(null)
    setFoldersDraft(enabled)
    const result = await run('folders', { kind: 'folders', enabled })
    setFoldersDraft(null)
    if (result === null) return
    if (typeof result === 'string') {
      setFoldersError(notSaved(result))
      return
    }
    // Absent: this session is no longer the one T3 is bound to, which is off here too.
    if ((parallelOf(result)?.folders ?? false) !== enabled) {
      setFoldersError(notSaved('DSH 没有确认这次改动'))
      return
    }
    setNotice({
      tone: 'ok',
      text: enabled ? '已打开：T3 可以自己选文件夹开新会话，不用再输码或换绑。'
        : '已关闭：T3 不能再自己选文件夹，正在那些文件夹里跑的已叫停。',
      en: enabled ? 'Enabled: T3 can pick folders and open new work sessions without re-pairing or switching sessions.'
        : 'Disabled: T3 can no longer pick custom folders; tasks running in those folders have been asked to stop.',
    })
  }

  async function cancelJob(id: string) {
    const result = await run(`cancel:${id}`, { kind: 'cancel', id }, () => {
      setConfirming(null)
      setCancels(prev => new Map(prev).set(id, 'sending'))
    })
    if (result !== null) setCancels(prev => new Map(prev).set(id, typeof result === 'string' ? { error: result } : 'sent'))
  }

  function reconcileJob(id: string) {
    setConfirming(null)
    void perform(`reconcile:${id}`, { kind: 'reconcile', id }, {
      action: '解除会话暂停',
      actionEn: 'Resume session',
      done: '已解除会话暂停。原任务已确认停止，结果仍不明，不会自动重发。',
      doneEn: 'Session resumed. The original task was confirmed stopped; outcome remains unknown and will not auto-resend.',
      check: v => reviewLifted(v, view, id),
    })
  }

  // Only an older host that lacked a batch marker when the list was opened
  // needs individual calls. A lost batch response must never enter this path.
  async function reviewIndividually(targets: readonly BatchReviewTarget[]) {
    let ok = 0
    let held = 0
    let more = 0
    let lastError = ''
    // Once held back, a task cannot silently rejoin this batch after a later refresh.
    const excluded = new Set<string>()
    for (const target of targets) {
      if (excluded.has(target.id)) { held++; continue }
      try {
        const latest = await send({ kind: 'reconcile', id: target.id })
        if (latest?.sessionId !== view.sessionId || !latest.enabled || !Array.isArray(latest.jobs)
          || latest.reviewBatch !== undefined) return
        for (const job of latest.jobs) {
          if (job.needsReview !== true || reviewBlocked(latest, job)) excluded.add(job.id)
        }
        if (hasNextReview(latest, view, target.id)) more++
        else if (reviewLifted(latest, view, target.id)) ok++
        else lastError = 'DSH 未返回预期状态'
      } catch (error) {
        lastError = describeError(error)
      }
    }
    return { ok, held, more, lastError }
  }

  async function reconcileBatch(targets: readonly BatchReviewTarget[]) {
    if (inflight.current || targets.length === 0 || unconfirmedView || !batchConfirm || batchConfirm.binding !== view.reviewBatch) return
    inflight.current = { read: false }
    setBatchConfirm(null)
    setBatchScripted(false)
    setRunning('reconcile:batch')
    setNotice({ tone: 'info', text: `正在放开 ${targets.length} 个会话…`, en: `Resuming ${targets.length} sessions…` })
    const unknown = (snapshot = view) => {
      setUnconfirmedView(snapshot)
      setNotice(BATCH_UNCONFIRMED)
    }
    try {
      const { binding } = batchConfirm
      const latest = binding === undefined ? undefined
        : await send({ kind: 'reconcile-batch', binding, ids: targets.map(t => t.id) })
      const result = binding === undefined ? await reviewIndividually(targets)
        : latest && batchOutcome(latest, view, targets)
      if (!result) return unknown(latest)
      setNotice(batchOutcomeNotice(result, targets.length, binding !== undefined))
    } catch (error) {
      if (isStaleReviewError(error)) {
        setNotice({ tone: 'err', text: `${STALE_REVIEW_TEXT}。` })
        return
      }
      unknown()
    } finally {
      inflight.current = null
      setRunning(null)
    }
  }

  function answer(id: string, accept: boolean, allowSend: boolean, typed: string, extended = false) {
    const current = view.pending
    if (!current || current.id !== id || (accept && normalizeCode(current.code) !== typed)) {
      setNotice({
        tone: 'err',
        text: '配对请求已变化，未作任何确认。请重新核对校验码。',
        en: 'Pairing request changed; nothing was confirmed. Check the verification code again.',
      })
      return
    }
    const wantExtended = accept && live && extended
    const action: PanelAction = wantExtended
      ? { kind: 'pair', id, accept, allowSend: accept && allowSend, extended: true }
      : { kind: 'pair', id, accept, allowSend: accept && allowSend }
    const gone = (v: BridgeView) => v.pending?.id !== id
    const durationNote = wantExtended ? '（本次保持连接 12 小时，断开或重启即失效，可随时撤销）' : ''
    const durationNoteEn = wantExtended ? ' (kept connected up to 12h; expires on disconnect or restart; revocable anytime)' : ''
    void perform(accept ? 'pair:accept' : 'pair:reject', action, accept
      ? {
          action: '确认配对',
          actionEn: 'Confirm pairing',
          check: v => gone(v) && v.connected && (!wantExtended || v.extended === true)
            && (v.sessionLinks ? v.sessionLinks.manual === (allowSend ? 'write' : 'read') : v.allowSend === allowSend),
          done: !allowSend ? v => `已确认配对${durationNote}。本次手动配对只能查看。`
            + (workerAccess(v) ? '记住本机仍可发单，会用订阅额度，开启官方余额后也可能扣费。' : '')
            : live ? `已确认配对${durationNote}。T3 可以查看、发送和取消任务。发单会用订阅额度，开启官方余额后也可能扣费。`
            : '已确认配对：T3 可以查看和取消任务，会话空闲后可发送任务。',
          doneEn: !allowSend ? v => `Pairing confirmed${durationNoteEn}. This manual pairing is read-only.`
            + (workerAccess(v) ? ' Your remembered grant can still dispatch tasks using subscription quota (or official balance if enabled).' : '')
            : live ? `Pairing confirmed${durationNoteEn}. T3 can view, send, and cancel tasks. Tasks use subscription quota (or official balance if enabled).`
            : 'Pairing confirmed: T3 can view and cancel tasks, and send tasks when the session is idle.',
        }
      : {
          action: '拒绝配对',
          actionEn: 'Reject pairing',
          check: gone,
          done: '已拒绝该配对请求。',
          doneEn: 'Pairing request rejected.',
        })
  }

  function copied(what: string, result: CopyResult, whatEn?: string) {
    const labelEn = whatEn ?? localize(what, 'en')
    setNotice(result === 'copied'
      ? { tone: 'ok', text: `已复制${what}。`, en: `Copied ${labelEn}.` }
      : result === 'selected'
        ? { tone: 'info', text: `已选中${what}，请按 Ctrl+C 复制。`, en: `Selected ${labelEn}. Press Ctrl+C to copy.` }
        : { tone: 'warn', text: `无法自动复制，请手动选中${what}后复制。`, en: `Could not copy automatically. Select ${labelEn} and copy manually.` })
  }

  function onPanelKeyDown(e: KeyboardEvent<HTMLElement>) {
    if (isImeKey(e)) return
    const inManagePage = view.enabled && manageOpen && manageAsPage
    // Allow Home/End scrolling from buttons, rows and the panel itself; leave inputs and list widgets untouched.
    if (!keepsHomeEnd(e.target) && (e.key === 'Home' || e.key === 'End') &&
        !e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey) {
      const local = e.target instanceof HTMLElement
        ? e.target.closest('.hb-batch-confirm')?.querySelector<HTMLElement>('.hb-batch-list') ??
          e.target.closest<HTMLElement>('.hb-manage') : null
      const scrollHost = local && (local.classList.contains('hb-batch-list') || local.scrollHeight > local.clientHeight)
        ? local : e.currentTarget.querySelector<HTMLElement>('.hb-body')
      if (scrollHost) {
        e.preventDefault()
        e.stopPropagation()
        scrollHost.scrollTop = e.key === 'End' ? scrollHost.scrollHeight : 0
      }
      return
    }
    if (e.ctrlKey && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'f' && findButton.current
      && !view.pending && !confirming && !inManagePage) {
      e.preventDefault()
      e.stopPropagation()
      if (finding) { findInput.current?.focus(); findInput.current?.select() }
      else openFind()
      return
    }
    // A nested timeline or active IME handles its key first.
    // Unified Esc order (innermost first): confirmations -> remember sub-forms -> 管理连接 -> 查找 -> outer dialog.
    if (e.key === 'Escape') {
      const bodyConfirm = !inManagePage && (confirming !== null || cleanupAsk)
      const hasRememberConfirm = rememberStep === 'revoke' || rememberStep === 'clear-unreadable'
      const hasRememberForm = rememberStep !== 'idle' && !hasRememberConfirm
      const closeLayer =
        manageConfirm !== null ? () => setManageConfirm(null)
        : bodyConfirm && confirming !== null ? () => setConfirming(null)
        : batchConfirm !== null ? () => setBatchConfirm(null)
        : bodyConfirm && cleanupAsk ? () => setCleanupAsk(false)
        : hasRememberConfirm ? () => setRememberStep('idle')
        : hasRememberForm ? () => setRememberStep('idle')
        : manageOpen ? () => {
            setManageOpen(false)
            manageToggle.current?.focus()
          }
        : finding ? closeFind
        : null
      if (closeLayer) {
        e.preventDefault()
        e.stopPropagation()
        if (!e.repeat) closeLayer()
      }
    }
  }

  function disclose(which: Disclosure, open: boolean) {
    setDisclosed(prev => prev[which] === open ? prev : { ...prev, [which]: open })
  }

  const liveModel = isLiveModel(view)
  const enableBlock = enableBlockReason({ view, flashMissing, down, live, liveModel })
  const acceptBlock = acceptBlockReason(view, reconnectWhileBusy)
  const modelName = `${view.provider || '—'} / ${view.model || '—'}`
  const expiredNow = !remembered && view.connected && typeof view.expiresAt === 'number' && view.expiresAt <= now
  const reasonInfo = sessionReason(view.reason, live, flashMissing)
  const reviewJobs = byTime.filter(job => job.state === 'uncertain' && job.needsReview === true)
  const reviewCount = reviewJobs.length
  const backgroundCount = reviewJobs.filter(job => job.backgroundActive === true).length
  const connBadge = connectionChip({
    view, expiredNow, cause: connTrack.cause, jobCount: byTime.length, needsReview, reviewCount,
    down, canParallelDispatch, flashMissing, reconnectWhileBusy, liveModel, live, hasLoad: load.length > 0, unfinished,
  })
  const reconnecting = !remembered && (connTrack.ever || connTrack.cause !== null || byTime.length > 0)
  const stillAllowed = stillAllowedActions({ view, remembered, manualActive, manualWithGrant, jobs: byTime })
  const confirmedAt = clock(received.at, true)
  const failedRead = readError !== undefined && !refreshing

  // The connection at a glance. A remembered authorisation outlasts individual clients.
  const connectionRows: ReactNode[] = []
  if (remembered) {
    connectionRows.push(
      <dt className="hb-k" key="scope-k">{t('授权', 'Grant', locale)}</dt>,
      <dd className="hb-v" key="scope-v">{t('已记住本机', 'Remembered', locale)} · {foldersActive ? localize(FOLDERS_SCOPE, locale) : t('仅当前会话', 'This session only', locale)}</dd>,
    )
  }
  if (view.connected || remembered) {
    connectionRows.push(
      <dt className="hb-k" key="perm-k">{t('权限', 'Access', locale)}</dt>,
      <dd className="hb-v hb-summary-line" key="perm-v">
        <Chip tone={canSend ? 'warn' : 'info'}>
          {canSend ? t('可发单', 'Can send', locale) : t('只能查看', 'Read-only', locale)}
        </Chip>
        {live && canSend && <span className="hb-dim">{
          view.route?.officialBalanceServesT3 === false
            ? t('发单仅走订阅额度，不扣官方余额', 'Tasks use subscription quota only; official balance is not billed', locale)
            : t('发单会用订阅额度，开启官方余额后也可能扣费', 'Tasks use subscription quota; official balance may be billed if enabled', locale)
        }</span>}
      </dd>,
    )
  }
  if (view.connected && (!remembered || manualActive)) {
    connectionRows.push(
      <dt className="hb-k" key="term-k">{manualWithGrant ? t('手动配对有效期', 'Manual pairing term', locale) : t('有效期', 'Duration', locale)}</dt>,
      <dd className="hb-v hb-summary-line" key="term-v">
        {view.extended === true ? (
          <>
            <Chip tone="info">{t('本次保持 12 小时', 'Keep connected 12h', locale)}</Chip>
            <span className="hb-dim">{t('断开、停用或重启即失效，可随时撤销', 'Expires on disconnect, disable, or restart; revocable anytime', locale)}</span>
          </>
        ) : (
          <Chip tone="muted">{t('默认（空闲 5 分钟 / 累计 30 分钟）', 'Default (5 min idle / 30 min max)', locale)}</Chip>
        )}
        {typeof view.expiresAt === 'number' && <span className="hb-dim">{localize(expiry(view.expiresAt, now), locale)}</span>}
      </dd>,
    )
  }
  if (lastSuccess) {
    connectionRows.push(
      <dt className="hb-k" key="ok-k">{t('上次成功', 'Last completed', locale)}</dt>,
      <dd className="hb-v hb-summary-line" key="ok-v">
        <Chip tone="ok">{t('已完成', 'Completed', locale)}</Chip>
        {lastEndpoint && <span className="hb-mono hb-summary-endpoint">{lastEndpoint}</span>}
        <span className="hb-mono hb-summary-job" title={lastSuccess.id}>{lastSuccess.id}</span>
        <span className="hb-dim">{clock(lastSuccess.updatedAt, true)}</span>
      </dd>,
    )
  }
  const guidance: ReactNode = remembered || view.remember?.cleanupPending ? null : view.connected ? (
    expiredNow ? (
      <p className="hb-banner hb-tone--err">
        <strong className="hb-strong">{t('授权已失效', 'Grant expired', locale)}</strong>
        {t('：等 T3 断开，或在底部「管理连接」先断开，再重新配对并用原任务号查状态。', ': wait for T3 to disconnect or disconnect under "Manage connection" below, then re-pair and check status using the original task ID.', locale)}
      </p>
    ) : !canSend ? (
      <p className="hb-text">
        {t('当前仅可查看状态（只读）。如需发送或取消任务，请在底部「管理连接」中先「断开连接」后重新配对并勾选发送权限；重新配对从只读开始。', 'Currently read-only. To send or cancel tasks, open "Manage connection" below, disconnect, re-pair, and check send permission. New pairings start read-only.', locale)}
      </p>
    ) : (
      <p className="hb-hint">{t('如需改回只读或更改权限，请在底部「管理连接」中断开后重新配对；重新配对从只读开始。', 'To switch back to read-only or change permissions, disconnect under "Manage connection" below and re-pair (starts read-only).', locale)}</p>
    )
  ) : !view.pending && !view.alias && view.remember ? (
    <p className="hb-text">
      {(needsReview && failedRead) || (!needsReview && unfinished) ? t('请先核对已有任务，避免重发。', 'Verify existing tasks first to avoid resending. ', locale) : ''}
      {view.remember.eligible && view.remember.hasCompletedJob && view.remember.canReRemember
        ? view.remember.grant && !view.remember.grant.isCurrentSession
          ? t('本机已记住另一个会话。要把自动连接移回这里，请在「管理连接」里选「换到当前会话」。', 'Another session is remembered on this device. To move auto-connect here, choose "Switch to this session" in "Manage connection". ', locale)
          : t('要重新记住这台电脑，请在「管理连接」里选「记住这台电脑」。', 'To remember this device again, choose "Remember this device" in "Manage connection". ', locale)
        : t('当前没有手动配对的连接名。', 'No manual pairing connection name is active. ', locale)}
      {t('要手动配对，请在「管理连接」里停用桥接，再重新启用。', 'To pair manually, disable the bridge in "Manage connection" and enable it again.', locale)}
    </p>
  ) : !view.pending ? (
    <DisconnectGuidance live={live} cause={connTrack.cause} unfinished={unfinished}
      needsReview={needsReview} latestJob={latestJob} now={now} locale={locale}
      endedAt={ended !== undefined && ended.reason === connTrack.cause ? ended.endedAt : undefined} />
  ) : null
  // The connection name is for pairing: once connected it moves into 连接与授权详情.
  const showName = !remembered && !view.connected && !view.pending && view.alias !== ''
  const connectionTitle = view.connected || remembered
    ? t('当前连接', 'Current connection', locale)
    : reconnecting
      ? t('重新连接', 'Reconnect', locale)
      : t('连接到 T3', 'Connect to T3', locale)
  const disableOnlyHint = !view.remember?.cleanupPending && !remembered && !view.connected
  const manageHint = disableOnlyHint
    ? null
    : view.remember?.cleanupPending
    ? t('自动连接已停用。请清除本机的旧授权记录。', 'Auto-connect is disabled. Clear the old authorization record on this device.', locale)
    : remembered && view.remember
    ? manualWithGrant
      ? t('手动配对和记住本机可以分别关闭。要同时停止两边，请选「停用桥接」。', 'Manual pairing and remembered device can be turned off separately. Choose "Disable bridge" to stop both.', locale)
      : t('要停止自动连接，请选「撤销记住本机」。要同时关闭这个会话的桥接，请选「停用桥接」。', 'Choose "Revoke remembered device" to stop auto-connect, or "Disable bridge" to turn off bridging for this session too.', locale)
    : remembered
    ? t('撤销后，T3 不能再自动连接、发送或取消任务；停用桥接也会撤销本机授权。撤销或停用都不等于任务已完成。', 'After revoking, T3 cannot auto-connect, send, or cancel tasks; disabling the bridge also revokes the device grant. Neither means tasks have finished.', locale)
    : t('断开后，T3 需由你本人重新输码配对，重新配对从只读开始；停用桥接会同时拒绝新的配对。断开不等于任务已完成。', 'After disconnecting, T3 must re-pair with a code entered by you (read-only by default); disabling also blocks new pairing. Disconnecting does not mean tasks finished.', locale)
  const mainGrant = view.remember?.grant && !view.remember.grant.isCurrentSession ? view.remember.grant : undefined
  function openMain(sessionId: string) {
    if (openSession?.(sessionId)) close(false)
    else setNotice({
      tone: 'err',
      text: '没能打开这个会话。可在 DSH 左侧会话列表里找到它。',
      en: 'Could not open this session. Find it in the DSH session list on the left.',
    })
  }
  const otherRememberedGrant = !view.enabled && !view.workerOf ? mainGrant : undefined
  const otherMainName = otherRememberedGrant
    && humanSessionName(otherRememberedGrant.sessionLabel, otherRememberedGrant.sessionId, sessionTitle)
  // Absent is not「没有待核实」: an older host never says, so the note then keeps its usual words.
  const otherReviews = otherRememberedGrant?.pendingReviewCount ?? 0
  const needsCleanup = live && !view.workerOf && !remembered && view.remember?.grant?.isCurrentSession &&
    (!view.enabled || view.remember.cleanupPending)
  const rememberMounted = Boolean(live && view.remember && ((view.enabled && manageOpen) || needsCleanup))
  if (!rememberMounted && rememberStep !== 'idle') setRememberStep('idle')
  function forget(clearing?: boolean) {
    if (view === failedCleanupView) return
    const retry = view.remember?.cleanupPending
    if (retry && (!view.remember?.grant?.isCurrentSession || view.rememberVersion === undefined)) {
      setNotice({
        tone: 'err',
        text: '请在原会话刷新状态后清除本机的旧记录。',
        en: 'Refresh status in the original session before clearing the old device record.',
      })
      return
    }
    const action: PanelAction = retry
      ? { kind: 'clear-revoked', version: view.rememberVersion! }
      : { kind: 'forgetDevice' }
    void perform('forgetDevice', action, clearing ? {
      action: '清除旧记录',
      actionEn: 'Clear old record',
      check: v => !!v.remember && !v.remember.unreadableRecord && !v.remember.grant,
      done: '已清除旧记录。你可以刷新状态或重新记住这台电脑。',
      doneEn: 'Cleared old record. You can refresh status or remember this device again.',
    } : {
      action: '撤销记住本机',
      actionEn: 'Revoke remembered device',
      check: v => !!v.remember && !v.remember.grant && !v.remember.unreadableRecord && !v.remembered,
      done: v => needsCleanup ? '已撤销记住本机，已清除残留记录。请核对原任务状态。'
        : '已撤销记住本机，已请求停止它派出的任务。'
          + (v.sessionLinks && v.sessionLinks.manual !== 'off' ? '手动配对仍在。' : ''),
      doneEn: v => needsCleanup ? 'Revoked remembered device and cleared leftover record. Verify original task status.'
        : 'Revoked remembered device and requested stopping its dispatched tasks.'
          + (v.sessionLinks && v.sessionLinks.manual !== 'off' ? ' Manual pairing remains active.' : ''),
    })
  }
  const showManagePage = view.enabled && manageOpen && manageAsPage
  const manageContent: ReactNode = view.enabled && manageOpen ? (
    <>
      {manageHint !== null && <p className="hb-hint">{manageHint}</p>}
      {manualWithGrant && (
        <p className="hb-text">
          {t('手动配对', 'Manual pairing: ', locale)}
          {view.sessionLinks?.manual === 'write' ? t('可发单', 'can send', locale) : t('只能查看', 'read-only', locale)}{t('。', '. ', locale)}
          {view.sessionLinks?.remembered === 'off'
            ? t('自动连接当前未连，T3 下次可按已记住的权限连接。', 'Auto-connect is currently idle; T3 can reconnect next time with the remembered permission.', locale)
            : view.sessionLinks?.remembered === 'write'
              ? t('自动连接可发单。', 'Auto-connect can send.', locale)
              : t('自动连接只能查看。', 'Auto-connect is read-only.', locale)}
        </p>
      )}
      {live && view.remember && (
        <RememberDeviceControl
          remember={view.remember}
          connected={view.connected}
          locked={locked}
          running={running}
          step={rememberStep}
          locale={locale}
          onStepChange={setRememberStep}
          onRemember={(allowSend, verb, verbEn) => {
            const action: PanelAction = view.rememberVersion !== undefined
              ? { kind: 'remember', allowSend, version: view.rememberVersion }
              : { kind: 'remember', allowSend }
            void run('remember', action, () => setNotice({ tone: 'info', text: `正在${verb}…`, en: `${verbEn}…` })).then(result => {
              if (result === null) return
              if (typeof result === 'string') {
                setNotice({
                  tone: 'err',
                  text: formatRememberFailure(verb, result),
                  en: isStaleRememberNotice(result)
                    ? 'Panel updated; click once more (refreshed automatically).'
                    : `${verbEn}: ${localize(result.replace(/[。.]+$/u, ''), 'en')}.`,
                })
                if (isStaleRememberNotice(result)) void refreshStatus()
              } else if (result.remember?.grant?.isCurrentSession === true && result.remember.grant.write === allowSend) {
                const unchanged = view.remembered && view.remember?.grant?.isCurrentSession && view.remember.grant.write === allowSend
                setNotice({
                  tone: 'ok',
                  text: unchanged
                    ? `记住权限没有变化（${allowSend ? '可发单' : '只能查看'}）。`
                    : `已${verb}（${allowSend ? '可发单' : '只能查看'}），立即生效。`,
                  en: unchanged
                    ? `Remembered permission unchanged (${allowSend ? 'can send' : 'read-only'}).`
                    : `${verbEn} (${allowSend ? 'can send' : 'read-only'}) applied immediately.`,
                })
              } else {
                setNotice({ tone: 'err', text: `${verb}：${UNCONFIRMED}。`, en: `${verbEn}: ${localize(UNCONFIRMED, 'en')}.` })
              }
            })
          }}
          onForget={forget}
          onOpenMain={openSession && mainGrant ? () => openMain(mainGrant.sessionId) : undefined}
          waitForRead={view === failedCleanupView}
          sessionTitle={sessionTitle}
          onCopied={result => copied('T3 配置', result, 'T3 config')}
        />
      )}
      <div className="hb-actions">
        {(manualActive || (view.connected && !remembered && !view.sessionLinks) || legacyRevoke) && (
          <button ref={revokeBtnRef} type="button" className="hb-btn" disabled={writing}
            onClick={() => {
              if (legacyRevoke) { setManageConfirm('revoke'); return }
              if (manualActive) {
                void perform('disconnect-manual', { kind: 'disconnect-manual' }, {
                  action: '断开手动配对',
                  actionEn: 'Disconnect manual pairing',
                  check: v => v.sessionLinks?.manual === 'off',
                  done: v => '已断开手动配对，并请求停止它派出的任务。'
                    + (v.remembered ? '记住本机仍有效。' : '') + '请核对任务状态。',
                  doneEn: v => 'Disconnected manual pairing and requested stopping its tasks.'
                    + (v.remembered ? ' Remembered device grant stays active.' : '') + ' Verify task status.',
                })
                return
              }
              void perform('disconnect', { kind: 'disconnect' }, {
                action: '断开 T3 连接',
                actionEn: 'Disconnect T3',
                check: v => !v.connected,
                done: '已断开 T3 连接。断开不等于任务已完成，请以任务状态为准。',
                doneEn: 'Disconnected from T3. Disconnecting does not mean tasks finished; check task status.',
              })
            }}>
            {running === 'disconnect' || running === 'disconnect-manual'
              ? (legacyRevoke ? t('正在撤销…', 'Revoking…', locale) : t('正在断开…', 'Disconnecting…', locale))
              : legacyRevoke ? t('撤销本机授权', 'Revoke device grant', locale)
              : manualWithGrant ? t('断开手动配对', 'Disconnect manual pairing', locale)
              : t('断开连接', 'Disconnect', locale)}
          </button>
        )}
        <button ref={disableBtnRef} type="button" className="hb-btn hb-btn--danger" disabled={writing}
          onClick={() => setManageConfirm('disable')}>
          {running === 'disable' ? t('正在停用…', 'Disabling…', locale) : t('停用桥接', 'Disable bridge', locale)}
        </button>
        {disableOnlyHint && (
          <span className="hb-hint" data-hb="disable-hint">
            {t('停用后，T3 无法再连接或配对本会话；已提交的任务请以任务状态为准。', 'Once disabled, T3 cannot connect or pair with this session; check task status for submitted tasks.', locale)}
          </span>
        )}
      </div>
      {manageConfirm !== null && (
        <div className="hb-manage-confirm" role="group"
          aria-label={manageConfirm === 'revoke' ? t('确认撤销本机授权', 'Confirm revoke device grant', locale) : t('确认停用桥接', 'Confirm disable bridge', locale)}>
          <p className="hb-text">
            {manageConfirm === 'revoke'
              ? t('撤销后 T3 不能再自动连上。桥接器会立即请求停止正在跑的任务，没发出的不再发出。确定撤销？', 'After revoking, T3 cannot auto-connect. Running tasks will be asked to stop and queued tasks will not start. Revoke now?', locale)
              : remembered
                ? t('停用后会同时撤销本机授权并拒绝新连接。桥接器会立即请求停止 T3 正在跑的任务，没发出的不再发出。确定停用？', 'Disabling also revokes the device grant and blocks new connections. Running T3 tasks will be asked to stop and queued tasks will not start. Disable now?', locale)
                : t('停用后 T3 无法再连接本会话。桥接器会立即请求停止 T3 正在跑的任务，没发出的不再发出。确定停用？', 'After disabling, T3 cannot connect to this session. Running T3 tasks will be asked to stop and queued tasks will not start. Disable now?', locale)}
          </p>
          <div className="hb-actions">
            <button ref={manageCancelRef} type="button" className="hb-btn" disabled={writing}
              onClick={() => setManageConfirm(null)}>
              {t('取消', 'Cancel', locale)}
            </button>
            {manageConfirm === 'revoke' ? (
              <button type="button" className="hb-btn hb-btn--danger" disabled={writing}
                onClick={() => {
                  setManageConfirm(null)
                  void perform('disconnect', { kind: 'disconnect' }, {
                    action: '撤销本机授权',
                    actionEn: 'Revoke device grant',
                    check: v => !v.connected && v.remembered !== true,
                    done: '已撤销本机授权并断开连接。如需再连，请在 T3 里重新发起手动配对，由你本人输入 6 位数字并按原任务号核对结果。',
                    doneEn: 'Revoked device grant and disconnected. To reconnect, initiate manual pairing from T3, enter the 6-digit code, and check results by original task ID.',
                  })
                }}>
                {t('确认撤销', 'Confirm revoke', locale)}
              </button>
            ) : (
              <button type="button" className="hb-btn hb-btn--danger" disabled={writing}
                onClick={() => {
                  setManageConfirm(null)
                  void perform('disable', { kind: 'disable' }, {
                    action: '停用桥接',
                    actionEn: 'Disable bridge',
                    check: v => !v.enabled,
                    done: v => v.remember?.grant
                      ? v.remember.grant.isCurrentSession
                        ? '已停用本会话的桥接。' + DEVICE_CLEANUP + '。'
                        : '已停用本会话的桥接。另一会话的本机授权不受影响。'
                      : remembered && !v.remember?.unreadableRecord
                        ? '已停用桥接并撤销本机授权。请先核对已有输出；重新启用后请在 T3 重新手动配对。'
                        : '已停用桥接，T3 无法再连接本会话。停用不等于任务已完成，请在会话中核对已有输出。',
                    doneEn: v => v.remember?.grant
                      ? v.remember.grant.isCurrentSession
                        ? 'Disabled bridge for this session. ' + localize(DEVICE_CLEANUP, 'en') + '.'
                        : 'Disabled bridge for this session. The remembered grant on the other session is unaffected.'
                      : remembered && !v.remember?.unreadableRecord
                        ? 'Disabled bridge and revoked device grant. Verify existing output; re-pair manually from T3 after re-enabling.'
                        : 'Disabled bridge; T3 can no longer connect to this session. Disabling does not mean tasks finished—verify output in the conversation.',
                  })
                }}>
                {t('确认停用', 'Confirm disable', locale)}
              </button>
            )}
          </div>
        </div>
      )}
    </>
  ) : null

  // One task to check in a work session: say which one, so the owner knows where to look.
  const reviewPlace = reviewCount === 1 && inWorker(reviewJobs[0]!) ? placeOf(reviewJobs[0]!, view, true) : undefined
  const reviewHint = backgroundCount
    ? t(`后台子任务还在运行${reviewCount > 1 ? ' · ' + backgroundCount + ' 笔' : ''}`, `Background subagent still running${reviewCount > 1 ? ` · ${backgroundCount}` : ''}`, locale)
    : t(`先到对话确认已停，不要重发${reviewPlace ? ' · 在 ' + reviewPlace : ''}`, `Verify stop in conversation, do not resend${reviewPlace ? ` · in ${localize(reviewPlace, 'en')}` : ''}`, locale)
  const reviewShort = narrowPanel && reviewCount > 1
  const reconcilableReviews = reviewJobs.filter(job => !reviewBlocked(view, job))
  if (confirming?.kind === 'reconcile' && !reconcilableReviews.some(job => job.id === confirming.id)) setConfirming(null)
  if (confirming?.kind === 'cancel' && !shown.some(job => job.id === confirming.id && jobMeta(job)?.cancellable === true)) setConfirming(null)
  // The list may shrink after it opens, but must never grow without another explicit choice.
  if (batchConfirm && view.enabled && batchConfirm.binding !== view.reviewBatch) {
    setBatchConfirm(null)
    setNotice({ tone: 'warn', text: '连接已变化。请重新打开名单核实。', en: 'Connection changed. Reopen the review list to verify.' })
  } else if (batchConfirm && view.enabled && (!view.pending || requestId === seenRequest)) {
    const pruned = pruneBatchReview(batchConfirm, view, reviewJobs)
    if (pruned !== undefined) setBatchConfirm(pruned)
  }
  const batchHeld = batchConfirm?.items.filter(item => item.held) ?? []
  const batchReady = batchConfirm?.items.filter(item => !item.held) ?? []
  const batchAction = batchReady.length
    ? t(`解除 ${batchReady.length} 个会话的暂停`, `Resume ${batchReady.length} ${batchReady.length === 1 ? 'session' : 'sessions'}`, locale)
    : t('等待核实', 'Awaiting review', locale)
  const hostCanJump = host !== undefined && (
    flashMissing
    || normalizeReasonCode(view.reason ?? '') === 'capability-unavailable'
    || normalizeReasonCode(view.reason ?? '') === 'security-disabled'
    || host.capabilities.some(cap => !cap.available)
  )
  function jumpToHost() {
    disclose('host', true)
    requestAnimationFrame(() => focusAndScroll(hostDetailsRef.current))
  }
  function openConversationFor(job: Job) {
    if (inWorker(job) && openSession && job.sessionId) {
      if (openSession(job.sessionId)) close(false)
      else setNotice({
        tone: 'err',
        text: '没能打开这个会话。可在 DSH 左侧会话列表里找到它。',
        en: 'Could not open this session. Find it in the DSH session list on the left.',
      })
      return
    }
    close()
  }
  function openBatchConfirm() {
    setBatchScripted(false)
    setBatchConfirm({
      binding: view.reviewBatch,
      items: reconcilableReviews.map(job => ({
        id: job.id, place: placeOf(job, view, true) ?? '本会话', started: startedText(job),
      })),
    })
  }
  // Nothing to act on and nothing running: the strip stays empty instead of saying so.
  // Usage read failure is already stated once in 订阅剩余 right below, so the strip does not repeat it.
  const quietStrip = !stale && !needsReview && readError === undefined && !activity && !connBadge.detail && batchConfirm === null
  // Expiry while still linked is the one connected state that needs action in the body.
  const bodyGuidance = view.connected && !remembered && !expiredNow ? null : guidance
  const connectedHint = view.connected && !remembered && !expiredNow ? guidance : null
  // The header already counts active tasks; the list title does not say it again.
  const jobsTitle = activeCount > 0 && !load.length
    ? t(`任务 · ${activeCount} 个进行中`, `Tasks · ${activeCount} active`, locale)
    : t('任务', 'Tasks', locale)
  const cleanable = cleanableWorkerCount(view, byTime)
  if (cleanable === 0 && cleanupAsk) setCleanupAsk(false)
  const reportedTotal = typeof view.totalJobs === 'number' && Number.isSafeInteger(view.totalJobs) && view.totalJobs >= 0
    ? view.totalJobs : undefined
  const olderCount = Math.max(byTime.length, reportedTotal ?? 0) - shown.length
  // Hide the empty task list before the bridge is enabled so first-time users see the enable form cleanly.
  const showJobs = view.enabled || shown.length > 0 || olderCount > 0 || cleanable > 0
  const wrongLiveModel = live && !liveModel && !flashMissing && (view.provider !== '' || view.model !== '')
  const bodyShowsReason = flashMissing || wrongLiveModel || unconfigured || (!view.available && !reconnectWhileBusy) || view.busy

  return (
    <section ref={panel} className="hb-panel" data-hb="panel" data-hb-narrow={narrowPanel ? 'true' : undefined} tabIndex={-1} lang={locale === 'en' ? 'en' : 'zh-CN'} aria-labelledby={titleId} aria-busy={locked}
      onFocus={e => {
        const target = e.target
        const row = target instanceof HTMLElement ? target.closest<HTMLElement>('li.hb-job') : null
        focusTrack.current = { inPanel: true, row }
        if (row === null && focusedJob !== undefined) setFocusedJob(undefined)
      }}
      onBlur={e => {
        const next = e.relatedTarget
        if (next instanceof Node && panel.current?.contains(next)) return
        focusTrack.current = { inPanel: false, row: null }
      }}
      onKeyDown={onPanelKeyDown}>
      <Header titleId={titleId} close={close} locale={locale} status={
        <div className="hb-status hb-snapshot">
          {!load.length ? <Chip tone={stale ? 'muted' : connBadge.tone}>{stale ? t('连接未确认', 'Connection unconfirmed', locale) : localize(connBadge.label, locale)}</Chip> : (
            <span className="hb-status-main">
              <Chip tone={stale ? 'muted' : connBadge.tone}>{stale ? t('连接未确认', 'Connection unconfirmed', locale) : localize(connBadge.label, locale)}</Chip>
              <span className="hb-status-load">
                {load.map((part, i) => <Fragment key={part}>{i > 0 && ' · '}<span>{localize(part, locale)}</span></Fragment>)}
              </span>
            </span>
          )}
          <span className="hb-status-meta">
            <time dateTime={new Date(received.at).toISOString()}>{confirmedAt}</time>{t(' 更新', ' updated', locale)}
            {!narrowPanel && usageReadFailed ? <span className="hb-status-meta-warn">{t('（用量未更新）', ' (usage stale)', locale)}</span> : null}
          </span>
          <span className="hb-sr-only" role="status">{!stale && !refreshing &&
            (usageReadFailed
              ? `${lastRead ? t('状态已刷新。', 'Status refreshed. ', locale) : ''}${t('订阅用量读取失败。', 'Failed to read subscription usage.', locale)}`
              : lastRead ? t('状态已刷新。', 'Status refreshed.', locale) : '')}</span>
        </div>
      }>
        {/* Its own refresh keeps it focusable (aria-disabled), so focus never falls out of the dialog. */}
        <button type="button" className="hb-btn hb-btn--icon hb-refresh" data-hb="refresh" disabled={locked && running !== 'read'}
          aria-label={t('刷新状态', 'Refresh status', locale)} aria-disabled={locked || undefined} aria-busy={refreshing || undefined}
          title={t('刷新状态（Shift+R）', 'Refresh status (Shift+R)', locale)}
          onClick={() => {
            if (locked) return
            void refreshStatus(true)
          }}>
          <RefreshIcon />
        </button>
      </Header>

      <div className={needsReview && !failedRead ? 'hb-flash hb-flash--attn' : quietStrip ? 'hb-flash hb-flash--quiet' : 'hb-flash'}>
        <div className="hb-readout" role="group" aria-label={t('刷新反馈', 'Refresh feedback', locale)} tabIndex={stale ? 0 : -1}>
          <p aria-live="assertive" aria-atomic="true" role={failedRead ? 'alert' : undefined}
            className={failedRead ? 'hb-notice hb-read-error' : 'hb-read-error'}>
            {failedRead && <>
              <strong>{t('刷新失败', 'Refresh failed', locale)}</strong>{t('：', ': ', locale)}{localize(describeError(readError), locale)}{t('。', '.', locale)}
            </>}
          </p>
          {!failedRead && <p className="hb-read-note">
            {needsReview ? <>
                <span className="hb-attn-place" data-hb="needs-review" title={reviewShort ? reviewHint : (reviewPlace ? localize(reviewPlace, locale) : undefined)}>
                  {reviewShort
                    ? (backgroundCount ? t('后台子任务还在运行', 'Subagent running', locale) : t('先确认已停，勿重发', 'Verify stop, do not resend', locale))
                    : reviewHint}
                </span>
                {reviewCount >= 2 && (
                  <button ref={batchTriggerRef} type="button" className="hb-btn hb-btn--text hb-attn-act"
                    disabled={locked || !!unconfirmedView || batchConfirm !== null || reconcilableReviews.length === 0}
                    onClick={openBatchConfirm}>
                    {t('批量核实…', 'Review all…', locale)}
                  </button>
                )}
                {reviewCount === 1 && reviewJobs[0] && (
                  <button type="button" className="hb-btn hb-btn--text hb-attn-act" onClick={() => openConversationFor(reviewJobs[0]!)}>
                    {t('去对话查看', 'Inspect chat', locale)}
                  </button>
                )}
                {!firstInView && <button type="button" className="hb-jump" onClick={jumpToCurrent} title={t('定位到待核实的任务', 'Jump to task pending review', locale)}>
                  {t('定位任务', 'Jump to task', locale)}</button>}
              </>
              : refreshing
                ? (stale
                  ? t('正在重试，仍显示上次确认的状态。', 'Retrying; still showing last confirmed state.', locale)
                  : quietStrip ? null : t('正在刷新，保留当前读数。', 'Refreshing; keeping current readings.', locale))
              : <>{activity ? <button type="button" className="hb-jump" onClick={jumpToCurrent}
                    title={t('定位到进行中的任务', 'Jump to active tasks', locale)}>{activity}<span aria-hidden="true"> ↓</span></button>
                    : connBadge.detail && localize(connBadge.detail, locale)}
                </>}
          </p>}
        </div>
        {batchConfirm && (
          <div className="hb-batch-confirm" role="group" aria-label={t('核实会话', 'Review sessions', locale)} aria-describedby={batchHintId}>
            <p className="hb-batch-instruction" id={batchHintId}>
              {t('请确认任务已停止。不会重发。', 'Confirm tasks have stopped. Nothing will auto-resend.', locale)}
              {reviewCount > batchReady.length && t(`另有 ${reviewCount - batchReady.length} 个会话保留暂停。`, ` ${reviewCount - batchReady.length} more remain paused.`, locale)}
            </p>
            <div className="hb-batch-list" role="region" aria-label={t('待核实会话名单', 'Sessions pending review', locale)} tabIndex={0}>
              {batchReady.length > 0 && <ReviewList items={batchReady} label={t('本次解除', 'Will resume', locale)} locale={locale} />}
              {batchHeld.length > 0 && <>
                <p className="hb-batch-held">{t('状态有变，这次不放开', 'State changed; keeping paused', locale)}</p>
                <ReviewList items={batchHeld} label={t('这次不放开', 'Keeping paused', locale)} locale={locale} />
              </>}
            </div>
            <div className="hb-actions">
              <button ref={batchCancelRef} type="button" className="hb-btn" disabled={locked} onClick={() => setBatchConfirm(null)}>{t('取消', 'Cancel', locale)}</button>
              <button type="button" className="hb-btn hb-btn--primary" disabled={locked || batchReady.length === 0} onClick={e => {
                if (live && !byPerson(e)) {
                  setBatchScripted(true)
                  setBatchConfirm(null)
                  return
                }
                void reconcileBatch(batchReady)
              }}>{batchAction}</button>
            </div>
          </div>
        )}
        {batchScripted && <p className="hb-notice hb-tone--err" role="alert">{t('只有你亲手点击才能解除暂停。', 'Only a manual click by you can lift the pause.', locale)}</p>}
        <div className="hb-feedback" aria-live="polite">
          {notice && (
            <p className={`hb-notice hb-tone--${notice.tone}`} role={notice.tone === 'err' ? 'alert' : undefined}>{renderNotice(notice, locale)}</p>
          )}
          <span className="hb-sr-only" role="status" data-hb="wait-live">
            {waitAnnouncement ? t(`任务正在${waitAnnouncement}`, `Task waiting: ${localize(waitAnnouncement, 'en')}`, locale) : ''}
          </span>
        </div>
      </div>

      {showManagePage && (
        <div className="hb-manage hb-manage--page" id={manageId} role="group" aria-label={t('管理连接', 'Manage connection', locale)}
          style={{ flex: '1 1 auto', minBlockSize: '4.5rem', overflow: 'auto', alignContent: 'start', padding: narrowPanel ? '10px 12px 12px' : '10px 24px 12px' }}>
          <div className="hb-manage-page-head">
            <button ref={manageBackRef} type="button" className="hb-btn hb-btn--text" data-hb="manage-back"
              onClick={() => setManageOpen(false)}>
              {t('← 返回', '← Back', locale)}
            </button>
            <h3 className="hb-section-title">{t('管理连接', 'Manage connection', locale)}</h3>
          </div>
          {manageContent}
        </div>
      )}

      {/* Hide the main body instead of unmounting it on narrow sub-pages so find text and expanded traces survive round-trips. */}
      <div className="hb-body" data-hb="body" hidden={showManagePage} style={showManagePage ? { display: 'none' } : undefined}>
        {needsCleanup && view.remember && (!view.enabled || !manageOpen) && (
          <div className="hb-section">
            <p className="hb-hint">
              {view.remember.cleanupPending
                ? localize(DEVICE_CLEANUP, locale) + t('。', '.', locale)
                : t('本机有一份尚未连接的记录。请先核对授权。', 'An unconnected device record exists on this machine. Review the authorization first.', locale)}
            </p>
            <RememberDeviceControl remember={view.remember} connected={false} locked={locked}
              running={running} step={rememberStep} locale={locale} onStepChange={setRememberStep} onForget={forget} onCopied={result => copied('T3 配置', result, 'T3 config')}
              waitForRead={view === failedCleanupView} sessionTitle={sessionTitle} cleanupOnly />
          </div>
        )}
        {otherRememberedGrant && (
          <div className="hb-other-session" data-hb="other-session" role="note">
            <span className="hb-other-session-text">
              {locale === 'en' ? (
                <>
                  Main session{otherMainName && <> <strong className="hb-strong">{otherMainName}</strong> </>}
                  {view.remember?.cleanupPending
                    ? ' has auto-connect disabled, with an old authorization record still pending cleanup.'
                    : view.remember?.unverified
                      ? ' has an unverified device grant and did not auto-connect.'
                      : otherReviews > 0
                        ? ` has ${otherReviews} ${otherReviews === 1 ? 'task' : 'tasks'} pending review. ${openSession ? 'Open it' : 'Switch to it in the DSH session list on the left'} and click "Bridge" to inspect.`
                        : ' is connected to the local bridge.'}
                </>
              ) : (
                <>
                  主会话{otherMainName && <> <strong className="hb-strong">{otherMainName}</strong> </>}{view.remember?.cleanupPending
                    ? '的自动连接已停用，旧授权记录尚未清除。' : view.remember?.unverified ? '的本机授权尚未核实，这次没有自动连接。'
                    : otherReviews > 0
                      ? `现在有 ${otherReviews} 笔任务等你核实。${openSession ? '打开后' : '请在 DSH 左侧会话列表切回它后'}点「桥接」查看。`
                      : '已连接本机桥接。'}
                </>
              )}
            </span>
            {openSession && (
              <button type="button" className="hb-btn hb-btn--text" onClick={() => openMain(otherRememberedGrant.sessionId)}>
                {t('打开主会话', 'Open main session', locale)}
              </button>
            )}
          </div>
        )}
        {intro && parallel && (
          <p className="hb-intro">
            <span className="hb-intro-text">{t('新功能：T3 可以同时派多笔，会自动新建工作会话。', 'New: T3 can dispatch tasks in parallel using dedicated work sessions.', locale)}</span>
            <button type="button" className="hb-btn hb-btn--text" onClick={() => {
              setIntro(false)
              disclose('details', true)
              requestAnimationFrame(() => (panel.current?.querySelector<HTMLElement>('.hb-switch') ?? panel.current)?.focus({ preventScroll: true }))
            }}>{t('去设置', 'Settings', locale)}</button>
            <button type="button" className="hb-btn hb-btn--text" onClick={() => {
              setIntro(false)
              panel.current?.focus({ preventScroll: true })
            }}>{t('知道了', 'Got it', locale)}</button>
          </p>
        )}
        {view.pending && (
          <PairPrompt key={`${view.pending.id}\u0000${view.pending.code}`} pending={view.pending} strict={live}
            connected={view.connected} block={acceptBlock} locked={locked} running={running} locale={locale} onAnswer={answer} />
        )}
        {!live && isSimulated(view) && (
          <p className="hb-banner hb-banner--sim" role="note">
            <strong className="hb-strong">{t('模拟环境', 'Simulation', locale)}</strong>
            {t('：任务、用量与额度均为模拟数据。', ': tasks, usage, and quotas shown here are simulated.', locale)}
          </p>
        )}
        {flashMissing ? (
          <p className="hb-banner hb-tone--err" role="status">
            <strong className="hb-strong">{t('Smart Flash 未加载', 'Smart Flash not loaded', locale)}</strong>
            {t('：只能看状态，不能发单。启用 Smart Flash 插件后点 ↻ 刷新。', ': status is read-only and tasks cannot be dispatched. Enable the Smart Flash plugin and click ↻ to refresh.', locale)}
            {stillAllowed.length > 0 ? t(` 仍可${anyOf(stillAllowed)}。`, ` You can still ${joinAnyOf(stillAllowed, 'en')}.`, locale) : ''}
            {hostCanJump && (
              <>{' '}<button type="button" className="hb-jump" onClick={jumpToHost}>{t('去诊断查看', 'View diagnostics', locale)}<span aria-hidden="true"> ↓</span></button></>
            )}
          </p>
        ) : wrongLiveModel ? (
          <p className="hb-banner hb-tone--warn">
            <strong className="hb-strong">{t('请先切换模型', 'Switch model first', locale)}</strong>
            {t(`：真实订阅桥接只服务「${LIVE_NAME}」，请先在上方模型菜单切换。`, `: live subscription bridging only serves "${localize(LIVE_NAME, 'en')}". Switch to it in the model menu above.`, locale)}
            {stillAllowed.length > 0 ? t(` 仍可${anyOf(stillAllowed)}。`, ` You can still ${joinAnyOf(stillAllowed, 'en')}.`, locale) : ''}
          </p>
        ) : unconfigured ? (
          view.enabled ? (
            <p className="hb-banner hb-tone--muted">
              {t('还没接入订阅账号。请先到「设置 → 模型」添加订阅账号，完成后点 ↻ 刷新。', 'No subscription account configured yet. Add one in Settings → Models, then click ↻ to refresh.', locale)}
              {stillAllowed.length > 0 ? t(` 仍可${anyOf(stillAllowed)}。`, ` You can still ${joinAnyOf(stillAllowed, 'en')}.`, locale) : ''}
            </p>
          ) : (
            <div className="hb-unconfigured" data-hb="unconfigured">
              <p className="hb-text hb-unavailable">
                {t('还没接入订阅账号。请先到「设置 → 模型」添加订阅账号，完成后点 ↻ 刷新。', 'No subscription account configured yet. Add one in Settings → Models, then click ↻ to refresh.', locale)}
              </p>
              {openSettings && (
                <div className="hb-actions">
                  <button type="button" className="hb-btn hb-btn--primary" onClick={() => {
                    void Promise.resolve(openSettings()).then(ok => {
                      if (ok) close(false)
                      else setNotice({
                        tone: 'warn',
                        text: '请从 DSH 侧栏打开「设置 → 模型」添加订阅账号。',
                        en: 'Open Settings → Models from the DSH sidebar to add a subscription account.',
                      })
                    })
                  }}>{t('去设置添加账号', 'Add account in Settings', locale)}</button>
                </div>
              )}
            </div>
          )
        ) : !view.available && !reconnectWhileBusy && !(view.busy && reasonCode === 'busy') ? (
          down?.kind === 'exhausted' ? (
            !showUsage ? (
              <p className={view.enabled ? 'hb-banner hb-tone--warn' : 'hb-text hb-unavailable'}>
                {t('订阅额度已用完', 'Subscription quota exhausted', locale)}
                {down.back && (locale === 'en' ? ` (${localize(down.back, 'en')})` : `（${down.back}）`)}
                {t('，等恢复后再试，也可点 ↻ 刷新。', '. Wait for reset or click ↻ to refresh.', locale)}
                {stillAllowed.length > 0 ? t(` 仍可${anyOf(stillAllowed)}。`, ` You can still ${joinAnyOf(stillAllowed, 'en')}.`, locale) : ''}
              </p>
            ) : null
          ) : (
            <p className={view.enabled ? 'hb-banner hb-tone--err' : 'hb-text hb-unavailable'}>
              <strong className="hb-strong">{t('桥接不可用', 'Bridge unavailable', locale)}</strong>{t('：', ': ', locale)}
              {reasonInfo.text ? localize(reasonInfo.text, locale) : t('当前会话暂不支持桥接', 'This session does not support bridging right now', locale)}{t('。', '.', locale)}
              {reasonInfo.next ? t(`下一步：${reasonInfo.next}`, ` Next: ${localize(reasonInfo.next, 'en')}`, locale) : ''}
              {stillAllowed.length > 0 ? t(` 仍可${anyOf(stillAllowed)}。`, ` You can still ${joinAnyOf(stillAllowed, 'en')}.`, locale) : ''}
              {reasonInfo.rawCode && <span className="hb-dim hb-mono">{locale === 'en' ? ` (${reasonInfo.rawCode})` : `（${reasonInfo.rawCode}）`}</span>}
              {hostCanJump && (
                <>{' '}<button type="button" className="hb-jump" onClick={jumpToHost}>{t('去诊断查看', 'View diagnostics', locale)}<span aria-hidden="true"> ↓</span></button></>
              )}
            </p>
          )
        ) : null}
        {view.busy && (
          view.enabled && canParallelDispatch ? (
            <p className="hb-banner hb-tone--info">
              <strong className="hb-strong">{t('主会话忙碌', 'Main session busy', locale)}</strong>
              {t('：新任务会继续走独立工作会话。', ': new tasks continue in separate work sessions.', locale)}
            </p>
          ) : (
            <p className="hb-banner hb-tone--warn">
              <strong className="hb-strong">{t('会话忙碌', 'Session busy', locale)}</strong>
              {view.enabled
                ? t('：可以配对、查看或在 DSH 取消已有任务；空闲后才能发送新任务。', ': you can still pair, inspect, or cancel running tasks in DSH; new tasks wait until idle.', locale)
                : t('：会话空闲后才能启用桥接。', ': wait until the session is idle to enable the bridge.', locale)}
            </p>
          )
        )}

        {view.enabled ? (
          (bodyGuidance !== null || showName) && (
            <Section title={connectionTitle} className="hb-connection-section">
              {bodyGuidance}
              {showName && <ConnectionName key={view.alias} name={view.alias} resetKey={readSeq} locale={locale} />}
            </Section>
          )
        ) : !unconfigured ? (
          <EnableForm live={live} ready={liveModel} flashMissing={flashMissing} block={enableBlock} showBlock={!bodyShowsReason} locked={locked}
            running={running === 'enable'} locale={locale}
            onEnable={alias => { typedAlias = alias; void perform('enable', { kind: 'enable', alias }, {
              action: '启用桥接',
              actionEn: 'Enable bridge',
              check: v => v.enabled && v.alias !== '',
              done: '已启用桥接。',
              doneEn: 'Bridge enabled.',
            }) }} />
        ) : null}

        {/* What is left comes before the task list, so it is never buried under a long history. */}
        {showUsage && !unconfigured && <UsageInfo route={view.route} live={live} now={now} sectionRef={usageSection}
          readFailed={usageReadFailed} history={received.usage?.meters} narrow={narrowPanel} locale={locale} />}

        {showJobs && <Section title={jobsTitle} className="hb-jobs-section" sectionRef={jobsSection} aside={
          (cleanable > 0 || shown.length > JOB_PREVIEW || finding) && <span className="hb-job-tools">
            {cleanable > 0 && !finding && (
              <button ref={cleanupToggleRef} type="button" className="hb-btn hb-btn--quiet hb-cleanup-btn" data-hb="cleanup-toggle" aria-expanded={cleanupAsk}
                disabled={locked} onClick={() => setCleanupAsk(ask => !ask)}>{t('清理已完成的会话', 'Archive completed', locale)}</button>
            )}
            {(shown.length > JOB_PREVIEW || finding) && (
              <button type="button" className="hb-btn hb-btn--quiet hb-find-btn" data-hb="find-toggle" ref={findButton}
                aria-expanded={finding} aria-keyshortcuts={finding ? 'Control+F Escape' : 'Control+F'}
                title={finding ? t('结束查找（Esc）', 'Close find (Esc)', locale) : t(`在最近 ${shown.length} 条里查找（Ctrl+F）`, `Search recent ${shown.length} tasks (Ctrl+F)`, locale)}
                onClick={() => finding ? closeFind() : openFind()}>{finding ? t('结束查找', 'Done', locale) : t('查找任务', 'Find', locale)}</button>
            )}
          </span>
        }>
          {cleanupAsk && cleanable > 0 && (
            <div className="hb-cleanup" data-hb="cleanup-confirm" role="group" aria-label={t('清理已完成的 T3 会话', 'Archive completed T3 work sessions', locale)}>
              <p className="hb-hint">
                {t(`把 ${cleanable} 个已完成的 T3 会话归档收起，不会删除。要找回：DSH 左侧「工作区」标题右边的「视图选项」→「仅显示已归档」。`, `Archive ${cleanable} completed T3 work ${cleanable === 1 ? 'session' : 'sessions'} (nothing is deleted). To view them again: Workspaces → View options → Archived only.`, locale)}
              </p>
              <div className="hb-actions">
                <button ref={cleanupCancelRef} type="button" className="hb-btn hb-btn--quiet" data-hb="cleanup-cancel" onClick={() => setCleanupAsk(false)}>{t('取消', 'Cancel', locale)}</button>
                <button type="button" className="hb-btn" data-hb="cleanup-submit" disabled={locked} onClick={() => void cleanupWorkers()}>{t(`归档 ${cleanable} 个`, `Archive ${cleanable}`, locale)}</button>
              </div>
            </div>
          )}
          {finding && (
            <div className="hb-find">
              <input ref={findInput} type="text" className="hb-input" data-hb="find-input" value={findText} autoComplete="off" spellCheck={false} maxLength={96}
                placeholder={t('任务号、会话名、端点或状态', 'Task ID, session name, endpoint, or status', locale)} aria-label={t('按任务号、会话名、端点或状态查找', 'Search by task ID, session name, endpoint, or status', locale)}
                onCompositionStart={() => { findComposing.current = true }}
                onCompositionEnd={e => { findComposing.current = false; setFindText(e.currentTarget.value); setFind(e.currentTarget.value) }}
                onChange={e => { const v = e.currentTarget.value; setFindText(v); if (!findComposing.current) setFind(v) }}
                onKeyDown={e => {
                  if (findComposing.current || isImeKey(e)) { e.stopPropagation(); return }
                  if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation() }
                }} />
              <span className="hb-hint" role="status">
                {matches && (matches.size
                  ? t(`匹配 ${matches.size} 条`, `${matches.size} ${matches.size === 1 ? 'match' : 'matches'}`, locale)
                  : t(`最近 ${shown.length} 条里没有。更早的任务回 T3 用任务号查。`, `No matches in recent ${shown.length} tasks. Check older tasks in T3 by task ID.`, locale))}
                {matches && shown.length - folded.size > matches.size && t(' · 进行中和待处理的任务仍显示', ' · Active and pending-review tasks stay visible', locale)}
              </span>
            </div>
          )}
          {unfinished && (
            <p className="hb-banner hb-tone--warn">
              {remembered
                ? t('现在没有 T3 连着，仍有任务在跑。用原任务号查，不要换号重发。', 'No T3 client connected right now, while tasks are still running. Check by original task ID; do not resend under a new ID.', locale)
                : t('T3 没连着，仍有任务在跑。断开不等于完成，以任务状态为准。', 'T3 is disconnected, while tasks are still running. Disconnecting does not mean completion—follow task status.', locale)}
            </p>
          )}
          {shown.length === 0 ? (
            <p className="hb-empty">
              {t('还没有任务。', 'No tasks yet. ', locale)}
              {view.connected && !canSend
                ? t('当前连接只能查看，T3 不能发单。', 'This connection is read-only; T3 cannot send tasks.', locale)
                : t('T3 发单后会出现在这里。', 'Tasks dispatched by T3 will appear here.', locale)}
            </p>
          ) : (
            <ul className="hb-jobs">
              {shown.map(job => (<Fragment key={job.id}>
                {queueFolded.size > 0 && job.id === queuedJobs[0]?.id && (
                  <li className="hb-queue">
                    <span className="hb-queue-text">
                      <span className="hb-queue-dot" aria-hidden="true" />
                      {t(`排队 ${queuedJobs.length} 笔`, `${queuedJobs.length} queued`, locale)}
                      <span className="hb-dim">{parallel?.effective === 0
                        ? t(' · 暂无可用名额', ' · No slots available', locale)
                        : parallel && parallel.effective !== undefined
                        && parallel.effective < parallel.max
                          ? t(` · 订阅名额现在只够同时跑 ${parallel.effective} 个`, ` · Quota allows ${parallel.effective} concurrent now`, locale)
                          : t(' · 有空位就自动开始', ' · Starts automatically when a slot opens', locale)}</span>
                    </span>
                    <button ref={queueToggleRef} type="button" className="hb-btn hb-btn--text hb-queue-toggle" aria-expanded={false}
                      aria-label={t(`展开排队中的 ${queuedJobs.length} 笔任务`, `Expand ${queuedJobs.length} queued tasks`, locale)}
                      onClick={() => { queueFocusRef.current = 'expanded'; setShowQueue(true) }}>{t('展开', 'Expand', locale)}</button>
                  </li>
                )}
                <JobRow job={job} hidden={folded.has(job.id) || queueFolded.has(job.id)} cancel={cancels.get(job.id)} strict={live}
                  repeated={sameReasonAbove(shown, job, id => folded.has(id) || queueFolded.has(id))}
                  place={placeOf(job, view, workerShown)}
                  subagents={ACTIVE_STATES.has(job.state) ? subagentsOf?.(job.sessionId ?? view.sessionId) : undefined}
                  onOpen={openSession && inWorker(job) ? () => {
                    if (job.sessionId) {
                      if (openSession(job.sessionId)) close(false)
                      else setNotice({
                        tone: 'err',
                        text: '没能打开这个会话。可在 DSH 左侧会话列表里找到它。',
                        en: 'Could not open this session. Find it in the DSH session list on the left.',
                      })
                    }
                  } : undefined}
                  // Single pending review already exposes「去对话查看」in the sticky strip above; keep the row button as fallback if a refresh error replaces that strip.
                  onInspectConversation={job.state === 'uncertain' && !(reviewCount === 1 && job.needsReview === true && !failedRead)
                    ? () => openConversationFor(job) : undefined}
                  compactReview={reviewCount > 1}
                  onFocusChange={focused => setFocusedJob(focused ? job.id : undefined)}
                  onTraceChange={open => setOpenTraces(ids => {
                    const rest = ids.filter(id => id !== job.id && shown.some(row => row.id === id))
                    return open ? [...rest, job.id] : rest
                  })}
                  confirming={confirming?.id === job.id ? confirming.kind : undefined}
                  locked={JOB_STATES.get(job.state)?.cancellable ? writing : locked}
                  reviewBlocked={reviewBlocked(view, job)}
                  locale={locale}
                  onAsk={kind => setConfirming({ kind, id: job.id })} onKeep={() => setConfirming(null)}
                  onCancel={() => void cancelJob(job.id)} onReconcile={() => reconcileJob(job.id)}
                  onCopied={result => copied('任务编号', result, 'task ID')} />
                {showQueue && queuedJobs.length > 1 && job.id === queuedJobs[queuedJobs.length - 1]?.id && (
                  <li className="hb-queue hb-queue--open">
                    <span className="hb-queue-text hb-dim">{t(`以上 ${queuedJobs.length} 笔在排队`, `${queuedJobs.length} queued above`, locale)}</span>
                    <button ref={queueToggleRef} type="button" className="hb-btn hb-btn--text hb-queue-toggle" aria-expanded={true}
                      aria-label={t('收起排队任务', 'Collapse queued tasks', locale)}
                      onClick={() => { queueFocusRef.current = 'collapsed'; setShowQueue(false) }}>{t('收起', 'Collapse', locale)}</button>
                  </li>
                )}
              </Fragment>))}
            </ul>
          )}
          {!matches && listed.length > preview && (
            <button type="button" className="hb-btn hb-btn--quiet hb-more" aria-expanded={folded.size === 0}
              onClick={toggleHistory}>
              {folded.size === 0
                ? t('收起较早的任务', 'Hide older tasks', locale)
                : t(`显示较早的 ${folded.size} 个`, `Show ${folded.size} older`, locale)}
            </button>
          )}
          {olderCount > 0 && (
            <p className="hb-hint">
              {t(`另有 ${olderCount} 个更早的任务没显示，回 T3 用任务号查。`, `${olderCount} older ${olderCount === 1 ? 'task is' : 'tasks are'} not shown; look them up in T3 by task ID.`, locale)}
            </p>
          )}
        </Section>}

        <div className="hb-disclosures">
          <details className="hb-details" open={disclosed.details}
            onToggle={e => disclose('details', e.currentTarget.open)}>
            <summary className="hb-details-summary">{t('连接与授权', 'Connection & access', locale)}</summary>
            <div className="hb-details-body">
              {parallel && (
                <ParallelControl value={parallelDraft ?? { enabled: parallel.enabled, max: parallel.max }}
                  pending={running === 'parallel'} error={parallelError} locked={locked} refreshing={refreshing}
                  available={parallel.available !== false} effective={parallel.effective} locale={locale}
                  onChange={next => void changeParallel(next)} />
              )}
              {parallel?.folders !== undefined && (
                <FoldersControl value={foldersDraft ?? parallel.folders} pending={running === 'folders'} error={foldersError}
                  locked={parallel.folders ? writing : locked} parallel={parallel.enabled} available={parallel.available !== false} locale={locale}
                  onChange={next => void changeFolders(next)} />
              )}
              {connectionRows.length > 0 && <dl className="hb-kv">{connectionRows}</dl>}
              {connectedHint}
              <SessionDetails view={view} live={live} liveModel={liveModel} modelName={modelName} locale={locale}
                onCopied={(what, result, whatEn) => copied(what, result, whatEn)} />
            </div>
          </details>
          {(host || showUsage) && (
            <details ref={hostDetailsRef} className="hb-details" open={disclosed.host} onToggle={e => disclose('host', e.currentTarget.open)}>
              <summary className="hb-details-summary">{t('诊断', 'Diagnostics', locale)}</summary>
              <div className="hb-details-body">
                {showUsage && <RouteInfo route={view.route} live={live} previousFields={received.usage?.routeFields} locale={locale} />}
                {host && <HostInfo host={host} locale={locale} />}
              </div>
            </details>
          )}
          <details className="hb-details" open={disclosed.rules} onToggle={e => disclose('rules', e.currentTarget.open)}>
            <summary className="hb-details-summary">{t('规则', 'Rules', locale)}</summary>
            <ul className="hb-rules" aria-label={t('桥接规则', 'Bridge rules', locale)}>
              {remembered ? (
                <>
                  <li className="hb-rule">
                    {foldersActive
                      ? t('已记住本机：T3 下次自动连上，直到你撤销；已允许同时派多笔，并可自己选文件夹开新会话。', 'Remembered device: T3 auto-connects until you revoke it; parallel tasks and custom folder work sessions are enabled.', locale)
                      : parallelActive
                        ? t('已记住本机：T3 下次自动连上，直到你撤销；已允许同时派多笔，新工作会话只用当前会话的文件夹。', 'Remembered device: T3 auto-connects until you revoke it; parallel tasks are enabled using this session\'s folder.', locale)
                        : t('已记住本机，仅限当前会话：T3 下次用本会话时自动连上，直到你撤销。', 'Remembered device (this session only): T3 auto-connects to this session until you revoke it.', locale)}
                  </li>
                  <li className="hb-rule">
                    {t(`在「管理连接」选「${view.remember ? '撤销记住本机' : '撤销本机授权'}」可停止自动连接。要同时断开手动配对，请选「停用桥接」。请以任务状态为准。`, `Choose "${view.remember ? 'Revoke remembered device' : 'Revoke device grant'}" under Manage connection to stop auto-connect, or "Disable bridge" to disconnect manual pairings too. Always check task status.`, locale)}
                  </li>
                  <li className="hb-rule">{t('待核实的任务先在 DSH 看清楚；桥接不会自动重发。', 'Inspect tasks pending review in DSH first; the bridge never auto-resends.', locale)}</li>
                </>
              ) : (
                <>
                  <li className="hb-rule">{t('连接空闲 5 分钟或累计 30 分钟自动断开；开着面板不会延长。', 'Connections auto-disconnect after 5 min idle or 30 min total; keeping this panel open does not extend it.', locale)}</li>
                  {live && <li className="hb-rule">{t('配对时勾选「本次保持连接 12 小时」最长保持 12 小时；断开、停用或 DSH 重启即失效，你可随时撤销。', 'Checking "Keep connected for 12 hours" during pairing lasts up to 12 hours; it expires on disconnect, disable, or DSH restart and can be revoked anytime.', locale)}</li>}
                  <li className="hb-rule">{t('配对等待码有效约 10 分钟，输码框只在 T3 申请期间出现。', 'Pairing codes expire in ~10 min; the code box only appears while T3 is requesting a pair.', locale)}</li>
                  <li className="hb-rule">{t('断开或到期不等于任务已完成，以任务状态为准；待核实的任务先在 DSH 看清楚，桥接不会自动重发。', 'Disconnecting or expiring does not mean tasks finished—follow task status. Inspect tasks pending review in DSH; the bridge never auto-resends.', locale)}</li>
                  <li className="hb-rule">{t('换会话或来了新的配对请求，已填的码和勾选都会清空；每次配对都从只读和默认时长开始。', 'Switching sessions or receiving a new request clears entered codes and checkboxes; every pairing starts read-only with default duration.', locale)}</li>
                </>
              )}
              <li className="hb-rule">{t('主会话里 T3 和你看到的是同一份上下文，私事另开对话说。', 'T3 shares the main session context with you; use a separate chat for private topics.', locale)}</li>
            </ul>
          </details>
        </div>
      </div>

      <footer className={manageOpen && view.enabled && !showManagePage ? 'hb-footer hb-footer--open' : 'hb-footer'} data-hb="footer">
        {view.enabled && !showManagePage && (
          <button ref={manageToggle} type="button" className="hb-btn hb-manage-toggle" data-hb="manage-toggle"
            aria-expanded={manageOpen} aria-controls={manageOpen ? manageId : undefined}
            onClick={() => setManageOpen(value => !value)}>
            {t('管理连接', 'Manage connection', locale)}
          </button>
        )}
        {view.enabled && manageOpen && !showManagePage && (
          <div className="hb-manage" id={manageId} role="group" aria-label={t('管理连接', 'Manage connection', locale)}>
            {manageContent}
          </div>
        )}
        <button ref={footerClose} type="button" className="hb-btn hb-footer-close" data-hb="footer-close" onClick={() => close()}>{t('关闭', 'Close', locale)}</button>
      </footer>
    </section>
  )
}

function DisconnectGuidance(props: DisconnectGuidanceInput & { locale: UiLocale }) {
  const { locale, ...input } = props
  const model = disconnectGuidanceModel(input)
  return model.tone ? (
    <p className={`hb-banner hb-tone--${model.tone}`}>
      {model.lead && <strong className="hb-strong">{localize(model.lead, locale)}</strong>}{localize(model.text, locale)}
    </p>
  ) : <p className="hb-text">{localize(model.text, locale)}</p>
}

/**
 * In-panel one-click 「记住这台电脑」 control inside 管理连接:
 * - Appears after a manual pairing with >=1 completed live job (or immediately after revoking to re-remember).
 * - Requires explicit permission choice (read-only default) + second confirmation.
 * - Shows remembered session, permission and timestamp; supports change-permission, switch-session and revoke.
 * - When T3 is not yet started with `--remembered`, shows a ready-to-paste `connector/current` config snippet.
 */
function RememberDeviceControl({
  remember, connected, locked, running, step, locale, onStepChange, onRemember, onForget, onOpenMain, onCopied, sessionTitle, cleanupOnly = false, waitForRead = false,
}: {
  remember: RememberView
  connected: boolean
  locked: boolean
  running: string | null
  step: RememberStep
  locale: UiLocale
  onStepChange: (next: RememberStep) => void
  onRemember?: (allowSend: boolean, verb: string, verbEn: string) => void
  cleanupOnly?: boolean
  waitForRead?: boolean
  onForget: (clearing?: boolean) => void
  /** Show the remembered main session; absent when the host cannot, or this is that session. */
  onOpenMain?: () => void
  onCopied: (result: CopyResult) => void
  /** The session's title in DSH's own list, for a grant that carries no usable label. */
  sessionTitle?: (sessionId: string) => string | undefined
}) {
  const groupId = useId()
  const snippetId = useId()
  const rootRef = useRef<HTMLDivElement>(null)
  const readOnlyRadioRef = useRef<HTMLInputElement>(null)
  const allowSendRadioRef = useRef<HTMLInputElement>(null)
  const safeCancelRevokeRef = useRef<HTMLButtonElement>(null)
  const safeCancelClearRef = useRef<HTMLButtonElement>(null)
  const grant = remember.grant
  const unreadable = !grant && remember.unreadableRecord === true
  // Not pendingReviewCount: a changed count must not close a confirmation the owner has open.
  const grantKey = rememberGrantKey(remember)
  const [allowSend, setAllowSend] = useState(false)
  const [seenGrantKey, setSeenGrantKey] = useState(grantKey)
  const openerAction = useRef<string | null>(null)
  const prevStep = useRef(step)
  if (seenGrantKey !== grantKey) {
    setSeenGrantKey(grantKey)
    setAllowSend(false)
  }

  useEffect(() => {
    const was = prevStep.current
    prevStep.current = step
    if (step === 'revoke') {
      safeCancelRevokeRef.current?.focus({ preventScroll: true })
    } else if (step === 'clear-unreadable') {
      safeCancelClearRef.current?.focus({ preventScroll: true })
    } else if (step === 'remember' || step === 'permission' || step === 'switch') {
      ;(allowSend ? allowSendRadioRef.current : readOnlyRadioRef.current)?.focus({ preventScroll: true })
    } else if (was !== 'idle') {
      if (focusLost()) {
        const target = (openerAction.current && rootRef.current?.querySelector<HTMLElement>(`[data-hb-action="${openerAction.current}"]`))
          || rootRef.current?.querySelector<HTMLElement>('button:not(:disabled)')
        if (target && !(target as HTMLButtonElement).disabled) target.focus({ preventScroll: true })
        else rootRef.current?.focus({ preventScroll: true })
      }
      openerAction.current = null
    }
  }, [step, allowSend, grantKey])

  const canShowInitial = !grant && !unreadable && remember.hasCompletedJob && (connected || remember.canReRemember === true)
  if (!grant && !unreadable && !canShowInitial) {
    return (
      <div ref={rootRef} tabIndex={-1} className="hb-remember" data-hb-remember="prerequisite" role="region" aria-label={t('记住这台电脑', 'Remember this device', locale)}>
        <p className="hb-hint" data-hb-remember-prereq="">
          {t('在当前会话完成至少 1 笔桥接任务后，就可以在这里一键「记住这台电脑」，重开 DSH 后无需再输 6 位数字。', 'Complete at least 1 bridge task in this session to enable one-click "Remember this device" and skip re-entering the 6-digit code after restarting DSH.', locale)}
        </p>
      </div>
    )
  }

  function openStep(next: Exclude<RememberStep, 'idle'>, actionKey: string) {
    openerAction.current = actionKey
    setAllowSend(next === 'permission' && grant ? !grant.write : false)
    onStepChange(next)
  }

  const busy = locked || running === 'remember' || running === 'forgetDevice'
  const writing = busy && running !== 'read'
  const verb = step === 'permission' ? '更改记住权限' : step === 'switch' ? '换到当前会话' : '记住这台电脑'
  const verbEn = step === 'permission' ? 'Change remembered permission' : step === 'switch' ? 'Switch to this session' : 'Remember this device'
  const verbDisplay = t(verb, verbEn, locale)
  const otherReviews = grant && !grant.isCurrentSession && !cleanupOnly && !remember.cleanupPending && !remember.unverified && !waitForRead
    ? (grant.pendingReviewCount ?? 0) : 0

  return (
    <div ref={rootRef} tabIndex={-1} className="hb-remember" data-hb-remember={grant ? 'active' : unreadable ? 'unreadable' : 'available'} role="region" aria-label={t('记住这台电脑', 'Remember this device', locale)}>
      {grant ? (
        <>
          <dl className="hb-kv" data-hb-remember-summary="">
            <dt className="hb-k">{t('已记住会话', 'Remembered session', locale)}</dt>
            <dd className="hb-v">{localize(formatGrantSession(grant, sessionTitle), locale)}</dd>
            <dt className="hb-k">{t('记住权限', 'Permission', locale)}</dt>
            <dd className="hb-v">{remember.cleanupPending ? t('已停止，记录待清除', 'Stopped; record pending cleanup', locale)
              : remember.unverified || waitForRead ? t('尚未核实，请刷新状态', 'Unverified; please refresh', locale)
              : cleanupOnly ? t('当前未连接', 'Not connected', locale)
              : grant.write ? t('可发单', 'Can send', locale) : t('只能查看', 'Read-only', locale)}</dd>
            <dt className="hb-k">{t('记住时间', 'Remembered at', locale)}</dt>
            <dd className="hb-v">{localize(formatRememberedTime(grant.rememberedAt), locale)}</dd>
          </dl>
          {step === 'idle' && (
            <div className="hb-actions">
              {cleanupOnly || remember.cleanupPending || waitForRead ? null : grant.isCurrentSession ? (
                <button type="button" className="hb-btn" data-hb-action="change-permission"
                  disabled={busy || !remember.eligible} onClick={() => openStep('permission', 'change-permission')}>
                  {t('改权限', 'Change permission', locale)}
                </button>
              ) : (
                <button type="button" className="hb-btn" data-hb-action="switch-session"
                  disabled={busy || !remember.eligible} onClick={() => openStep('switch', 'switch-session')}>
                  {t('换到当前会话', 'Switch to this session', locale)}
                </button>
              )}
              {remember.cleanupPending && !grant.isCurrentSession
                ? <span className="hb-hint">{t('请到原会话清除旧记录。', 'Clear the old record from the original session.', locale)}</span>
                : <button type="button" className="hb-btn" data-hb-action="revoke-remember"
                    disabled={writing || waitForRead} onClick={() => openStep('revoke', 'revoke-remember')}>
                    {t('撤销记住本机', 'Revoke remembered device', locale)}
                  </button>}
            </div>
          )}
          {!remember.eligible && (
            <p className="hb-banner hb-tone--warn" data-hb-remember-blocked="">
              {localize(rememberIneligibleText(remember.ineligibleReason), locale)}
            </p>
          )}
        </>
      ) : unreadable ? (
        <>
          <p className="hb-banner hb-tone--warn" data-hb-remember-unreadable="">
            {t('这台电脑上有一份读不懂的旧授权（可能来自更新的版本或文件已损坏），未自动覆盖。如需重新记住，请先清除旧记录。', 'An unreadable legacy authorization file exists on this device (from a newer version or corrupted) and was not overwritten. Clear the old record first to remember this device again.', locale)}
          </p>
          {step === 'idle' && (
            <div className="hb-actions">
              <button type="button" className="hb-btn" data-hb-action="clear-unreadable"
                disabled={busy} onClick={() => openStep('clear-unreadable', 'clear-unreadable')}>
                {t('清除旧记录', 'Clear old record', locale)}
              </button>
            </div>
          )}
        </>
      ) : (
        <>
          {step === 'idle' && (
            <div className="hb-actions">
              <button type="button" className="hb-btn" data-hb-action="start-remember"
                disabled={busy || !remember.eligible} onClick={() => openStep('remember', 'start-remember')}>
                {t('记住这台电脑', 'Remember this device', locale)}
              </button>
            </div>
          )}
          {!remember.eligible && (
            <p className="hb-banner hb-tone--warn" data-hb-remember-blocked="">
              {t('无法记住这台电脑：', 'Cannot remember this device: ', locale)}{localize(rememberIneligibleText(remember.ineligibleReason), locale)}
            </p>
          )}
        </>
      )}

      {(step === 'remember' || step === 'permission' || step === 'switch') && (
        <div className="hb-remember-confirm" data-hb-remember-form={step} role="group" aria-label={verbDisplay}>
          <p className="hb-text">
            {step === 'switch'
              ? t('换到当前会话后，原会话的自动连接立即失效。桥接器会请求停止用原授权派出的任务，没发出的不再发出。请选择权限并确认。', 'Switching to this session immediately invalidates auto-connect on the previous session. Running tasks from the old grant will be asked to stop and queued tasks will not start. Choose permission and confirm.', locale)
              : step === 'permission'
                ? t('更改权限立即生效。改为「只能查看」后，桥接器会请求停止用这份授权派出的任务，没发出的不再发出。请选择权限并确认。', 'Permission changes take effect immediately. Switching to read-only asks running tasks from this grant to stop and blocks queued ones. Choose permission and confirm.', locale)
                : t('记住后，这台电脑上的 T3 启动时无需再输校验码，立即生效且不断开当前连接。请选择权限并确认：', 'Once remembered, T3 on this device connects without a verification code, effective immediately without dropping the current link. Choose permission and confirm:', locale)}
          </p>
          <div className="hb-actions" role="radiogroup" aria-label={t('选择记住权限', 'Choose remembered permission', locale)}>
            <label className="hb-check">
              <input ref={readOnlyRadioRef} type="radio" className="hb-radio" name={groupId} value="read-only" checked={!allowSend} disabled={busy}
                onChange={() => setAllowSend(false)} />
              <span>{t('只能查看', 'Read-only', locale)}</span>
            </label>
            <label className="hb-check">
              <input ref={allowSendRadioRef} type="radio" className="hb-radio" name={groupId} value="allow-send" checked={allowSend} disabled={busy}
                onChange={() => setAllowSend(true)} />
              <span>{t('可发单', 'Can send', locale)}</span>
            </label>
          </div>
          <div className="hb-actions">
            <button type="button" className="hb-btn" data-hb-action="cancel-remember"
              disabled={writing} onClick={() => onStepChange('idle')}>
              {t('取消', 'Cancel', locale)}
            </button>
            <button type="button" className="hb-btn hb-btn--primary" data-hb-action="confirm-remember"
              disabled={busy || !onRemember} onClick={() => { onStepChange('idle'); onRemember?.(allowSend, verb, verbEn) }}>
              {running === 'remember' ? t(`正在${verb}…`, 'Saving…', locale) : t(`确认${verb}`, `Confirm`, locale)}
            </button>
          </div>
        </div>
      )}

      {step === 'revoke' && (
        <div className="hb-remember-confirm" data-hb-remember-form="revoke" role="group" aria-label={t('确认撤销记住本机', 'Confirm revoke remembered device', locale)}>
          <p className="hb-text">{remember.cleanupPending
            ? t('这次只清除上次未能删除的授权记录，不影响手动配对。', 'This only clears the leftover authorization record from earlier and does not affect manual pairing.', locale)
            : t('撤销后 T3 不能再自动连上。桥接器会立即请求停止通过这份授权派出的任务，没发出的不再发出。手动配对不受影响。', 'After revoking, T3 cannot auto-connect. Running tasks from this grant will be asked to stop and queued tasks will not start. Manual pairing is unaffected.', locale)}</p>
          <div className="hb-actions">
            <button ref={safeCancelRevokeRef} type="button" className="hb-btn" data-hb-action="cancel-remember"
              disabled={writing} onClick={() => onStepChange('idle')}>
              {t('取消', 'Cancel', locale)}
            </button>
            <button type="button" className="hb-btn hb-btn--danger" data-hb-action="confirm-revoke"
              disabled={writing} onClick={() => { onStepChange('idle'); onForget(false) }}>
              {running === 'forgetDevice' ? t('正在撤销…', 'Revoking…', locale) : t('确认撤销', 'Confirm revoke', locale)}
            </button>
          </div>
        </div>
      )}

      {step === 'clear-unreadable' && (
        <div className="hb-remember-confirm" data-hb-remember-form="clear-unreadable" role="group" aria-label={t('确认清除旧记录', 'Confirm clear old record', locale)}>
          <p className="hb-text">{t('清除后会删除这份读不懂的旧授权文件，删除后无法恢复。确认要清除吗？', 'This deletes the unreadable legacy authorization file and cannot be undone. Clear it now?', locale)}</p>
          <div className="hb-actions">
            <button ref={safeCancelClearRef} type="button" className="hb-btn hb-btn--primary" data-hb-action="cancel-remember"
              disabled={busy} onClick={() => onStepChange('idle')}>
              {t('取消', 'Cancel', locale)}
            </button>
            <button type="button" className="hb-btn hb-btn--danger" data-hb-action="confirm-clear-unreadable"
              disabled={busy} onClick={() => { onStepChange('idle'); onForget(true) }}>
              {running === 'forgetDevice' ? t('正在清除…', 'Clearing…', locale) : t('确认清除旧记录', 'Confirm clear', locale)}
            </button>
          </div>
        </div>
      )}

      {otherReviews > 0 && (
        <div className="hb-remember-config hb-other-session" data-hb-remember-review="" role="note">
          <span className="hb-other-session-text hb-hint">
            {locale === 'en'
              ? `The remembered session above has ${otherReviews} ${otherReviews === 1 ? 'task' : 'tasks'} pending review. ${onOpenMain ? 'Open it and click "Bridge" to inspect.' : 'Switch to it in the DSH session list on the left and click "Bridge" to inspect.'}`
              : `上述已记住会话现在有 ${otherReviews} 笔任务等你核实。${onOpenMain ? '打开后点「桥接」查看。' : '请在 DSH 左侧会话列表切回它后点「桥接」查看。'}`}
          </span>
          {onOpenMain && (
            <button type="button" className="hb-btn hb-btn--text" disabled={writing} onClick={onOpenMain}>
              {t('打开主会话', 'Open main session', locale)}
            </button>
          )}
        </div>
      )}

      {grant?.isCurrentSession && !cleanupOnly && !remember.cleanupPending && !remember.unverified && !waitForRead && remember.needsRememberedArg && remember.t3ConfigSnippet && (
        <div className="hb-remember-config" data-hb-remember-config="">
          <p className="hb-hint">
            {locale === 'en' ? (
              <>Your T3 connector is not started with <code className="hb-mono">--remembered</code> yet. Update T3's MCP settings as shown below and restart T3 to auto-connect:</>
            ) : (
              <>当前 T3 连接器尚未使用 <code className="hb-mono">--remembered</code> 启动参数。按下面配置或指引改好 T3 的 MCP 设置并重开 T3 会话即可自动接回：</>
            )}
          </p>
          <pre id={snippetId} className="hb-mono" data-hb-t3-snippet="">{remember.t3ConfigSnippet}</pre>
          <div className="hb-actions">
            <CopyButton value={remember.t3ConfigSnippet} what="T3 配置" whatEn="T3 config" target={snippetId} locale={locale} onResult={onCopied} />
          </div>
        </div>
      )}
    </div>
  )
}

function RefreshIcon() {
  return (
    <svg className="hb-icon" width="16" height="16" viewBox="0 0 16 16" aria-hidden="true" focusable="false">
      <path d="M13.25 8A5.25 5.25 0 1 1 11.7 4.3L13.25 5.85M13.25 2.75v3.1h-3.1" fill="none" stroke="currentColor"
        strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

function CloseIcon() {
  return (
    <svg className="hb-icon" width="16" height="16" viewBox="0 0 16 16" aria-hidden="true" focusable="false">
      <path d="M4 4l8 8m0-8-8 8" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
    </svg>
  )
}

function Header({ titleId, close, status, locale, children }: {
  titleId: string; close: () => void; status?: ReactNode; locale: UiLocale; children?: ReactNode
}) {
  return (
    <header className="hb-header hb-header--panel" data-hb="header">
      <h2 className="hb-title" data-hb="title" id={titleId}>{t('T3 任务桥接', 'T3 Task Bridge', locale)}</h2>
      <div className="hb-header-actions">
        <button
          type="button"
          className="hb-lang-btn"
          data-hb="lang-toggle"
          aria-label={locale === 'en' ? '切换到中文' : 'Switch to English'}
          title={locale === 'en' ? '切换到中文' : 'Switch to English'}
          onClick={() => { toggleUiLocale() }}
        >
          {locale === 'en' ? '中文' : 'EN'}
        </button>
        {children}
        <button type="button" className="hb-btn hb-btn--icon hb-close" data-hb="close" aria-label={t('关闭面板', 'Close panel', locale)} onClick={() => close()}>
          <CloseIcon />
        </button>
      </div>
      {status ?? <p className="hb-subtitle">{t('Harness Bridge · 仅作用于当前会话', 'Harness Bridge · This session only', locale)}</p>}
    </header>
  )
}

function focusAndScroll(target: HTMLElement | null | undefined) {
  target?.focus({ preventScroll: true })
  // Aligning to the top also scrolls the outer dialog under its sticky header.
  target?.scrollIntoView?.({ block: 'nearest' })
}

function Section({ title, className, dataHb, sectionRef, focusable, aside, children }: {
  title: string; className?: string; dataHb?: string; sectionRef?: RefObject<HTMLElement | null>; focusable?: boolean
  aside?: ReactNode; children: ReactNode
}) {
  const id = useId()
  return (
    <section ref={sectionRef} tabIndex={focusable ? -1 : undefined}
      className={className ? `hb-section ${className}` : 'hb-section'} data-hb={dataHb} aria-labelledby={id}>
      {aside ? (
        <div className="hb-section-head">
          <h3 className="hb-section-title" id={id}>{title}</h3>
          {aside}
        </div>
      ) : <h3 className="hb-section-title" id={id}>{title}</h3>}
      {children}
    </section>
  )
}

function Chip({ tone, children }: { tone: Tone; children: ReactNode }) {
  return <span className={`hb-chip hb-tone--${tone}`}>{children}</span>
}

/** Session, model and bridge facts: needed now and then, so they open on demand. */
function SessionDetails({ view, live, liveModel, modelName, locale, onCopied }: {
  view: BridgeView; live: boolean; liveModel: boolean; modelName: string; locale: UiLocale
  onCopied: (what: string, result: CopyResult, whatEn?: string) => void
}) {
  const sessionRef = useId()
  const aliasRef = useId()
  const alias = view.enabled && view.alias !== '' && (view.connected || view.remembered === true || view.pending !== undefined)
  return (
    <dl className="hb-kv hb-details-body">
      <dt className="hb-k">{t('会话', 'Session', locale)}</dt>
      <dd className="hb-v hb-id-line">
        <code className="hb-mono hb-id" id={sessionRef}>{view.sessionId}</code>
        <CopyButton value={view.sessionId} what="会话编号" whatEn="session ID" target={sessionRef} locale={locale} onResult={result => onCopied('会话编号', result, 'session ID')} />
      </dd>
      <dt className="hb-k">{t('模型', 'Model', locale)}</dt>
      <dd className="hb-v">
        {liveModel ? localize(LIVE_NAME, locale) : (live ? t(`未切到「${LIVE_NAME}」`, `Not switched to "${localize(LIVE_NAME, 'en')}"`, locale) : modelName)}
      </dd>
      <dt className="hb-k">{t('桥接', 'Bridge', locale)}</dt>
      <dd className="hb-v"><Chip tone={view.enabled ? 'ok' : 'muted'}>{view.enabled ? t('已启用', 'Enabled', locale) : t('已关闭（默认）', 'Off (default)', locale)}</Chip></dd>
      {alias && (
        <>
          <dt className="hb-k">{t('连接名', 'Connection name', locale)}</dt>
          <dd className="hb-v hb-id-line">
            <code className="hb-mono hb-id" id={aliasRef}>{view.alias}</code>
            <CopyButton value={view.alias} what="连接名" whatEn="connection name" target={aliasRef} locale={locale} onResult={result => onCopied('连接名', result, 'connection name')} />
          </dd>
        </>
      )}
      {/* Remembered sessions already state their session scope in 授权 above; avoid repeating it here. */}
      {(!view.remembered || live) && (
        <>
          <dt className="hb-k">{t('范围', 'Scope', locale)}</dt>
          <dd className="hb-v">{view.remembered ? t('真实订阅', 'Live subscription', locale) : !live ? t('仅当前会话', 'This session only', locale) : localize(LIVE_SCOPE, locale)}</dd>
        </>
      )}
    </dl>
  )
}

function HostInfo({ host, locale }: { host: HostDiagnostics; locale: UiLocale }) {
  const version = redact(host.bridgeVersion, 64) || t('未知', 'Unknown', locale)
  const caps = Array.isArray(host.capabilities) ? host.capabilities.slice(0, 12) : []
  return (
    <Section title={t('宿主诊断', 'Host diagnostics', locale)} className="hb-host">
      <dl className="hb-kv">
        <dt className="hb-k">{t('Bridge 版本', 'Bridge version', locale)}</dt>
        <dd className="hb-v hb-mono">{version}</dd>
        <dt className="hb-k">Smart Flash</dt>
        <dd className="hb-v">
          <Chip tone={host.flashAvailable ? 'ok' : 'warn'}>{host.flashAvailable ? t('已加载', 'Loaded', locale) : t('未加载', 'Not loaded', locale)}</Chip>
        </dd>
      </dl>
      {caps.length > 0 ? (
        <ul className="hb-caps" aria-label={t('宿主能力列表', 'Host capabilities', locale)}>
          {caps.map((cap, i) => {
            const id = redact(cap.id, 64) || `cap-${i}`
            const label = CAPABILITY_NAMES.get(id)
            const ver = typeof cap.version === 'string' ? redact(cap.version, 32) : ''
            return (
              <li className="hb-cap" key={`${id}:${i}`}>
                <div className="hb-cap-main">
                  <span className="hb-cap-name">{label ? localize(label, locale) : id}</span>
                  {label && <span className="hb-mono hb-dim">{id}</span>}
                  {ver !== '' && <span className="hb-cap-ver hb-mono">{ver}</span>}
                </div>
                <Chip tone={cap.available ? 'ok' : 'warn'}>{cap.available ? t('可用', 'Available', locale) : t('不可用', 'Unavailable', locale)}</Chip>
              </li>
            )
          })}
        </ul>
      ) : (
        <p className="hb-hint">{t('宿主暂未上报额外能力。', 'Host has not reported additional capabilities.', locale)}</p>
      )}
    </Section>
  )
}

/**
 * Copies a long identifier without making it take room: the clipboard when the WebView allows
 * it, otherwise the identifier is selected for Ctrl+C. The panel says which happened.
 */
function CopyButton({ value, what, whatEn, target, locale, onResult }: {
  value: string; what: string; whatEn?: string; target: string; locale: UiLocale; onResult: (result: CopyResult) => void
}) {
  const [done, setDone] = useState<CopyResult | null>(null)
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  useEffect(() => () => clearTimeout(timer.current), [])
  function settle(result: CopyResult) {
    setDone(result)
    onResult(result)
    clearTimeout(timer.current)
    timer.current = setTimeout(() => setDone(null), 2000)
  }
  async function copy() {
    if (navigator.clipboard?.writeText) {
      try {
        await navigator.clipboard.writeText(value)
        settle('copied')
        return
      } catch { /* The local WebView can deny clipboard access; select the text instead. */ }
    }
    const element = document.getElementById(target)
    const selection = window.getSelection()
    if (element === null || selection === null) {
      settle('manual')
      return
    }
    const range = document.createRange()
    range.selectNodeContents(element)
    selection.removeAllRanges()
    selection.addRange(range)
    settle('selected')
  }
  return (
    <button type="button" className="hb-copy" aria-label={t(`复制${what}`, `Copy ${whatEn ?? localize(what, 'en')}`, locale)} aria-describedby={target} onClick={() => void copy()}>
      {done === 'copied' ? t('已复制', 'Copied', locale) : done === 'selected' ? t('已选中', 'Selected', locale) : t('复制', 'Copy', locale)}
    </button>
  )
}

/** The alias the user typed is not echoed back by the Host; keep it beside the generated name so they can tell sessions apart. */
let typedAlias = ''
function aliasLabelOf(name: string): string {
  try {
    const key = 'hb-alias-label:' + name
    if (typedAlias !== '' && localStorage.getItem(key) === null) localStorage.setItem(key, typedAlias)
    typedAlias = ''
    return localStorage.getItem(key) ?? ''
  } catch { return '' }
}

function ConnectionName({ name, resetKey, locale }: { name: string; resetKey?: number; locale: UiLocale }) {
  const value = useRef<HTMLElement>(null)
  const [message, setMessage] = useState<CopyResult | ''>('')
  const [lastReset, setLastReset] = useState(resetKey)
  if (resetKey !== lastReset) {
    setLastReset(resetKey)
    if (message !== '') setMessage('')
  }
  const [label] = useState(() => aliasLabelOf(name))
  async function copy() {
    if (navigator.clipboard?.writeText) {
      try {
        await navigator.clipboard.writeText(name)
        setMessage('copied')
        return
      } catch { /* The local WebView can deny clipboard access; select the text instead. */ }
    }
    if (!value.current) return
    value.current.focus()
    const selection = window.getSelection()
    if (!selection) {
      setMessage('manual')
      return
    }
    const range = document.createRange()
    range.selectNodeContents(value.current)
    selection.removeAllRanges()
    selection.addRange(range)
    setMessage('selected')
  }
  const statusMessage = message === 'copied'
    ? t('已复制完整连接名。', 'Copied full connection name.', locale)
    : message === 'selected'
      ? t('已选中完整连接名，请按 Ctrl+C 复制。', 'Selected full connection name. Press Ctrl+C to copy.', locale)
      : message === 'manual'
        ? t('请手动选中完整连接名并复制。', 'Please select and copy the full connection name manually.', locale)
        : ''
  return (
    <div className="hb-connection">
      <span className="hb-label">{t('完整连接名', 'Full connection name', locale)}</span>
      <div className="hb-connection-row">
        {label !== '' && <span className="hb-connection-alias">{label} ·</span>}
        <code className="hb-connection-name hb-mono" data-hb="connection-name" tabIndex={0} ref={value} aria-label={t(`完整连接名：${name}`, `Full connection name: ${name}`, locale)}>{name}</code>
        <button type="button" className="hb-btn" onClick={() => void copy()}>{t('复制连接名', 'Copy name', locale)}</button>
      </div>
      {statusMessage && <p className="hb-hint" role="status">{statusMessage}</p>}
    </div>
  )
}

function EnableForm({ live, ready, flashMissing, block, showBlock = true, locked, running, locale, onEnable }: {
  live: boolean; ready: boolean; flashMissing: boolean; block: string | null; showBlock?: boolean; locked: boolean; running: boolean; locale: UiLocale
  onEnable: (alias: string) => void
}) {
  const id = useId()
  const [alias, setAlias] = useState('')
  const [composing, setComposing] = useState(false)
  const problem = aliasProblem(alias)
  const shown = !composing && alias.trim() !== '' && problem !== null

  function onAliasKeyDown(e: KeyboardEvent<HTMLInputElement>) {
    if (e.key === 'Escape' && (composing || isImeKey(e))) {
      e.stopPropagation()
      return
    }
    if (e.key === 'Enter' && !composing && !isImeKey(e)) {
      e.preventDefault()
    }
  }

  return (
    <Section title={t('启用桥接', 'Enable bridge', locale)}>
      {live && (
        <ol className="hb-steps" aria-label={t('启用步骤', 'Setup steps', locale)}>
          <li className="hb-step">
            {flashMissing ? (
              locale === 'en'
                ? <>Load the Smart Flash plugin and choose "{localize(LIVE_NAME, 'en')}" <Chip tone="warn">Not loaded</Chip></>
                : <>加载 Smart Flash 插件并选「{LIVE_NAME}」 <Chip tone="warn">未加载</Chip></>
            ) : (
              locale === 'en'
                ? <>Select model "{localize(LIVE_NAME, 'en')}"{' '}<Chip tone={ready ? 'ok' : 'warn'}>{ready ? 'Selected' : 'Not selected'}</Chip></>
                : <>选模型「{LIVE_NAME}」{' '}<Chip tone={ready ? 'ok' : 'warn'}>{ready ? '已选择' : '未选择'}</Chip></>
            )}
          </li>
          <li className="hb-step">{t('填别名并点「启用桥接」，复制完整连接名给 T3。', 'Enter an alias, click "Enable bridge", and copy the full connection name to T3.', locale)}</li>
          <li className="hb-step">{t('T3 发起配对后，由你本人输入 6 位数字。', 'After T3 requests pairing, enter the 6-digit code yourself.', locale)}</li>
        </ol>
      )}
      <div className="hb-field">
        <label className="hb-label" htmlFor={id}>{t('会话别名', 'Session alias', locale)}</label>
        <input id={id} className="hb-input" data-hb="alias-input" value={alias} maxLength={64} autoComplete="off" spellCheck={false}
          aria-invalid={shown} aria-describedby={`${id}-hint`}
          onCompositionStart={() => setComposing(true)}
          onCompositionEnd={e => { setComposing(false); setAlias(e.currentTarget.value) }}
          onKeyDown={onAliasKeyDown}
          onChange={e => setAlias(e.currentTarget.value)} />
        <div className="hb-quick-row">
          <p className="hb-hint" id={`${id}-hint`}>{t('给这个会话起个名字（1–32 个字），方便你在 T3 里认出它。', 'Name this session (1–32 chars) so you can recognize it in T3.', locale)}</p>
          <span className="hb-hint hb-quick-label">{t('快捷填入', 'Quick fill', locale)}</span>
          {QUICK_ALIASES.map(preset => {
            const label = localize(preset, locale)
            return (
              <button key={preset} type="button" className="hb-btn hb-btn--chip" disabled={locked}
                onClick={() => setAlias(label)}>
                {label}
              </button>
            )
          })}
        </div>
        {shown && <p className="hb-error-text" role="alert">{localize(problem, locale)}</p>}
      </div>
      <div className="hb-actions">
        <button type="button" className="hb-btn hb-btn--primary" data-hb="enable-submit" title={block ? localize(block, locale) : undefined} disabled={composing || problem !== null || block !== null || locked}
          onClick={() => onEnable(alias.trim())}>
          {running ? t('正在启用…', 'Enabling…', locale) : t('启用桥接', 'Enable bridge', locale)}
        </button>
        {block && showBlock ? <span className="hb-hint">{localize(block, locale)}</span>
          : !block && !composing && alias.trim() === '' ? <span className="hb-hint">{t('先填上面的会话别名。', 'Enter a session alias above first.', locale)}</span> : null}
      </div>
    </Section>
  )
}

function PairPrompt({ pending, connected, strict, block, locked, running, locale, onAnswer }: {
  pending: { id: string; code: string }; connected: boolean; strict: boolean; block: string | null
  locked: boolean; running: string | null; locale: UiLocale
  onAnswer: (id: string, accept: boolean, allowSend: boolean, typed: string, extended?: boolean) => void
}) {
  const codeId = useId()
  const sendId = useId()
  const extId = useId()
  const promptRef = useRef<HTMLElement>(null)
  const [entered, setEntered] = useState('')
  const [allowSend, setAllowSend] = useState(false)
  const [extended, setExtended] = useState(false)
  const [scripted, setScripted] = useState(false)
  const [composing, setComposing] = useState(false)
  const expected = normalizeCode(pending.code)
  const typed = normalizeCode(entered)
  // The real bridge pairs with six digits only; the old simulation accepted 4–32 characters.
  const valid = strict ? /^\d{6}$/.test(expected) : expected.length >= 4 && expected.length <= 32
  const match = valid && !composing && typed === expected

  // Scroll the newly arrived pairing request into view without stealing focus.
  useEffect(() => {
    const el = promptRef.current
    if (!el || typeof el.scrollIntoView !== 'function') return
    const reduced = typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      && window.matchMedia('(prefers-reduced-motion: reduce)').matches
    el.scrollIntoView({ block: 'nearest', behavior: reduced ? 'auto' : 'smooth' })
  }, [])

  /** On the real bridge only the person's own typing and clicks count; anything scripted wipes the draft. */
  function byHand(event: Gesture): boolean {
    if (!strict || byPerson(event)) return true
    setScripted(true)
    setComposing(false)
    setEntered('')
    setAllowSend(false)
    setExtended(false)
    return false
  }
  function onCodeKeyDown(e: KeyboardEvent<HTMLInputElement>) {
    if (e.key === 'Escape' && (composing || isImeKey(e))) {
      e.stopPropagation()
      return
    }
    // Enter in the code field must never confirm pairing by accident.
    if (e.key === 'Enter' && !composing && !isImeKey(e)) {
      e.preventDefault()
    }
  }
  function onCheckKeyDown(e: KeyboardEvent<HTMLInputElement>) {
    if (e.key === 'Enter' && !isImeKey(e)) {
      e.preventDefault()
    }
  }
  // Never hint whether a partial entry is right: the code must come from T3, not from guessing here.
  const status: Notice | null = !valid
    ? { tone: 'err', text: t('这个请求的校验码格式异常，只能拒绝。', 'This pairing code format is invalid; reject the request.', locale) }
    : scripted ? { tone: 'err', text: t('检测到不是你亲手完成的输入或点击，已清空。请看着 T3 亲手输入校验码。', 'Non-manual input or click detected; fields cleared. Type the code shown in T3 yourself.', locale) }
    : composing ? { tone: 'muted', text: t('输入法组字中…', 'Composing IME input…', locale) }
    : typed === '' ? null
    : typed.length < expected.length ? { tone: 'muted', text: t(`已输入 ${typed.length}/${expected.length} 位。`, `Entered ${typed.length}/${expected.length} digits.`, locale) }
    : match ? { tone: 'ok', text: t('校验码一致。', 'Verification code matches.', locale) }
    : { tone: 'err', text: t('校验码不一致。若这不是你刚在 T3 发起的请求，请拒绝。', 'Code does not match. Reject if you did not just initiate this from T3.', locale) }
  return (
    <Section title={t('T3 请求配对', 'T3 pairing request', locale)} className="hb-pair" dataHb="pair" sectionRef={promptRef}>
      <p className="hb-text">
        {strict
          ? t('请亲自输入 T3 显示的 6 位数字，10 分钟内有效。不是你发起的请拒绝。', 'Enter the 6-digit code shown in T3 yourself (valid for 10 min). Reject if you did not initiate this.', locale)
          : t('输入 T3 显示的校验码。如果不是你发起的请求，请拒绝。', 'Enter the verification code shown in T3. Reject if you did not initiate this request.', locale)}
      </p>
      {connected && <p className="hb-banner hb-tone--warn">{t('本会话已有 T3 连接。若这不是你本人发起的新请求，请拒绝。', 'T3 is already connected to this session. Reject if you did not start a new request.', locale)}</p>}
      <div className="hb-field">
        <label className="hb-label" htmlFor={codeId}>
          {t('T3 显示的校验码', 'Verification code from T3', locale)}
          {valid ? t(`（${expected.length} 位）`, ` (${expected.length} digits)`, locale) : ''}
        </label>
        <input id={codeId} className="hb-input hb-input--code" data-hb="pair-code-input" value={entered} maxLength={64} disabled={!valid}
          autoComplete="off" autoCorrect="off" autoCapitalize="characters" spellCheck={false}
          inputMode={/^\d+$/.test(expected) ? 'numeric' : 'text'} aria-invalid={status?.tone === 'err'}
          onCompositionStart={e => { if (byHand(e)) setComposing(true) }}
          onCompositionEnd={e => {
            if (!byHand(e)) return
            setComposing(false)
            setScripted(false)
            setEntered(e.currentTarget.value)
          }}
          onKeyDown={onCodeKeyDown}
          onChange={e => {
            if (!byHand(e)) return
            setScripted(false)
            setEntered(e.currentTarget.value)
          }} />
        {status && <p className={`hb-code-status hb-tone--${status.tone}`} role="status">{status.text}</p>}
      </div>
      <label className="hb-check">
        <input type="checkbox" className="hb-checkbox" data-hb="pair-allow-send" checked={allowSend} aria-describedby={sendId}
          onKeyDown={onCheckKeyDown}
          onChange={e => { if (byHand(e)) setAllowSend(e.currentTarget.checked) }} />
        <span className="hb-check-label">{t('允许 T3 发送和取消任务', 'Allow T3 to send and cancel tasks', locale)}</span>
      </label>
      <p className="hb-hint" id={sendId}>
        {strict
          ? t('默认只能查看。勾选后可发单，任务会用订阅额度。Smart Flash 开启官方余额时，T3 任务也可能扣费。工具审批权仍归你。', 'Read-only by default. Checking allows T3 to send tasks using your subscription quota (or official balance if enabled in Smart Flash). Tool approvals remain yours.', locale)
          : t('不勾选时，T3 只能查看状态。', 'When unchecked, T3 can only read status.', locale)}
      </p>
      {strict && (
        <>
          <label className="hb-check">
            <input type="checkbox" className="hb-checkbox" data-hb="pair-extended" checked={extended} aria-describedby={extId}
              onKeyDown={onCheckKeyDown}
              onChange={e => { if (byHand(e)) setExtended(e.currentTarget.checked) }} />
            <span className="hb-check-label">{t('本次保持连接 12 小时', 'Keep connected for 12 hours', locale)}</span>
          </label>
          <p className="hb-hint" id={extId}>
            {t('默认空闲 5 分钟 / 累计 30 分钟。断开、停用或 DSH 重启即失效，本人可随时撤销。', 'Default is 5 min idle / 30 min max. Expires on disconnect, disable, or DSH restart; revocable anytime.', locale)}
          </p>
        </>
      )}
      <div className="hb-actions">
        <button type="button" className="hb-btn hb-btn--primary" data-hb="pair-confirm" disabled={!match || block !== null || locked}
          onClick={e => { if (byHand(e)) onAnswer(pending.id, true, allowSend, typed, strict && extended) }}>
          {running === 'pair:accept' ? t('正在确认…', 'Confirming…', locale) : t('确认配对', 'Confirm pairing', locale)}
        </button>
        <button type="button" className="hb-btn" data-hb="pair-reject" disabled={locked && running !== 'read'} onClick={() => onAnswer(pending.id, false, false, '', false)}>
          {running === 'pair:reject' ? t('正在拒绝…', 'Rejecting…', locale) : t('拒绝', 'Reject', locale)}
        </button>
        {block && <span className="hb-hint">{localize(block, locale)}</span>}
      </div>
    </Section>
  )
}

function ReviewList({ items, label, locale }: { items: readonly BatchReviewTarget[]; label: string; locale: UiLocale }) {
  return (
    <ul role="list" aria-label={label}>
      {items.map(({ id, place, started }) => (
        <li key={id}>
          <span className="hb-batch-place">{localize(place, locale)}</span>{' '}
          <span className="hb-batch-meta">
            {started && <>{localize(started, locale)} · </>}<code className="hb-mono" title={id}>{id.slice(0, 8)}</code>
          </span>
        </li>
      ))}
    </ul>
  )
}

function JobRow({ job, hidden, repeated, place, subagents, onOpen, onInspectConversation, compactReview, cancel, confirming, locked, reviewBlocked, strict, locale, onAsk, onKeep, onCancel, onReconcile, onCopied, onFocusChange, onTraceChange }: {
  job: Job; hidden: boolean
  /** The same reason was already said by a row above (several tasks stuck the same way). */
  repeated?: boolean
  /** Which session the task runs in, once several can; `onOpen` shows a work session in DSH. */
  place?: string; subagents?: SubagentSummary; onOpen?: () => void; onInspectConversation?: () => void; compactReview?: boolean
  cancel: Cancel | undefined; confirming?: JobAction['kind']; locked: boolean; reviewBlocked: boolean
  strict: boolean; locale: UiLocale; onAsk: (kind: JobAction['kind']) => void; onKeep: () => void; onCancel: () => void
  onReconcile: () => void; onCopied: (result: CopyResult) => void
  onFocusChange: (focused: boolean) => void; onTraceChange: (expanded: boolean) => void
}) {
  const idRef = useId()
  const reviewRef = useId()
  const rowRef = useRef<HTMLLIElement>(null)
  const safeCancelRef = useRef<HTMLButtonElement>(null)
  const safeReconcileRef = useRef<HTMLButtonElement>(null)
  const askCancelRef = useRef<HTMLButtonElement>(null)
  const askReconcileRef = useRef<HTMLButtonElement>(null)
  const shownConfirm = useRef(confirming)
  const [scripted, setScripted] = useState(false)
  // A task asked to stop says so until the runtime confirms it, instead of still reading 运行中 (or looking stuck).
  const meta: JobMeta = jobMeta(job) ?? { label: `未知状态（${job.state}）`, tone: 'warn' }
  // Once the owner has confirmed the stop, an old cancel that was never confirmed is no longer an open question.
  const feedback = stopConfirmed(job) ? null : cancelFeedback(job.state, cancel)
  const error = jobReason(job, traceErrorLabel)
  const explain = (error !== '' || (job.state === 'uncertain' && job.needsReview !== true)) && !repeated
  const started = job.state === 'uncertain' ? startedText(job) : ''
  const endpoint = taskEndpoint(job)
  const waitLine = jobWaitLine(job)
  const placeDisplay = place !== undefined ? localize(place, locale) : undefined

  // When a confirmation opens, move focus to the non-destructive option so a
  // repeated Enter press never triggers cancellation or reconciliation by accident.
  // When it closes with focus inside it (Esc, 保留任务, 暂不解除, a new pairing request),
  // focus returns to the button that opened it, or to the row while that button is
  // disabled: never to the page, where Esc and Tab would leave the dialog.
  useEffect(() => {
    const closed = shownConfirm.current
    shownConfirm.current = confirming
    if (confirming === 'cancel') safeCancelRef.current?.focus()
    else if (confirming === 'reconcile') safeReconcileRef.current?.focus()
    else if (closed !== undefined && focusLost()) {
      const opener = closed === 'cancel' ? askCancelRef.current : askReconcileRef.current
      const rowVisible = rowRef.current !== null && rowRef.current.isConnected && !rowRef.current.hidden && !rowRef.current.closest('[hidden]')
      if (opener !== null && !opener.disabled && rowVisible) opener.focus()
      else (rowFallbackButton(rowRef.current) ?? (rowVisible ? rowRef.current : null))?.focus({ preventScroll: true })
    }
  }, [confirming])

  return (
    <li className="hb-job" ref={rowRef} tabIndex={-1} hidden={hidden} data-hb-queued={job.state === 'queued' ? 'true' : undefined}
      onFocus={() => onFocusChange(true)} onBlur={() => onFocusChange(false)}>
      <div className="hb-job-head">
        <Chip tone={meta.tone}>{localize(meta.label, locale)}</Chip>
        <span className="hb-job-id hb-mono" id={idRef} title={job.id}>
          {job.id.length > 12 ? <>{job.id.slice(0, 8)}<span className="hb-job-id-rest">{job.id.slice(8)}</span></> : job.id}
        </span>
        <CopyButton value={job.id} what="任务编号" whatEn="task ID" target={idRef} locale={locale} onResult={onCopied} />
        {placeDisplay !== undefined && (
          <span className="hb-job-place">
            <span className="hb-job-place-name" title={placeDisplay}><span className="hb-sr-only">{t('会话：', 'Session: ', locale)}</span>{placeDisplay}</span>
            {onOpen && <button type="button" className="hb-btn hb-btn--text hb-job-open" aria-label={t(`打开会话 ${placeDisplay}`, `Open session ${placeDisplay}`, locale)}
              aria-describedby={idRef} title={t('在 DSH 里打开这个会话', 'Open this session in DSH', locale)} onClick={onOpen}>{t('打开', 'Open', locale)}</button>}
          </span>
        )}
        {subagents && subagents.total > 0 && (
          <span className="hb-job-subagents" data-hb="job-subagents">
            {t(`子智能体 ${subagents.total}`, `${subagents.total} ${subagents.total === 1 ? 'subagent' : 'subagents'}`, locale)}
          </span>
        )}
        <span className="hb-job-when">
          {endpoint !== '' && !job.trace && <span className="hb-job-route">{endpoint}</span>}
          <span>{clock(job.updatedAt, true)}</span>
        </span>
      </div>
      {waitLine !== '' && <p className="hb-job-next" data-hb="job-wait">{localize(waitLine, locale)}</p>}
      {(started !== '' || explain) && (
        <p className={job.state === 'uncertain' ? 'hb-job-next' : 'hb-job-next hb-job-error'}>
          {started !== '' && `${localize(started, locale)}${t('。', '. ', locale)}`}
          {explain && error !== '' && `${localize(error, locale)}${t('。', '.', locale)}`}
          {explain && job.state === 'uncertain' && (job.needsReview === true
            ? (compactReview ? '' : t('确认已停后再继续。', ' Confirm stopped before resuming.', locale))
            : (error === '' ? t('先到对话里看它停了没有，不要重发。', 'Check in the conversation whether it stopped; do not resend.', locale) : ''))}
        </p>
      )}
      <div className="hb-job-foot">
        {job.trace && <TraceView trace={job.trace} compact endpoint={endpoint || undefined} hideWait={waitLine.includes('已等 ') || /\bwaited\b/i.test(waitLine)} stopConfirmed={stopConfirmed(job)} locale={locale} refreshShortcut onExpandedChange={onTraceChange}/>}
        {meta.cancellable && confirming !== 'cancel' && (
          <button ref={askCancelRef} type="button" className="hb-btn hb-btn--text hb-job-act" disabled={locked} aria-describedby={idRef}
            aria-label={cancel === undefined ? t('取消任务', 'Cancel task', locale) : undefined} onClick={() => onAsk('cancel')}>
            {cancel === 'sending' ? t('正在发送取消…', 'Cancelling…', locale) : cancel === undefined ? t('取消', 'Cancel', locale) : t('重新发送取消', 'Retry cancel', locale)}
          </button>
        )}
        {job.state === 'uncertain' && (onInspectConversation || (job.needsReview === true && confirming !== 'reconcile')) && (
          <span className="hb-job-acts">
            {onInspectConversation && (
              <button type="button" className="hb-btn hb-btn--text hb-job-act" disabled={locked} onClick={onInspectConversation}>
                {t('去对话查看', 'Inspect chat', locale)}
              </button>
            )}
            {job.needsReview === true && confirming !== 'reconcile' && (
              <button ref={askReconcileRef} type="button" className="hb-btn hb-job-act" disabled={locked || reviewBlocked} aria-describedby={idRef}
                title={t('只解除会话暂停，不会重新发送原任务', 'Only resumes the session; will not resend the original task', locale)} onClick={() => onAsk('reconcile')}>
                {t('已停止，继续会话…', 'Stopped, resume session…', locale)}
              </button>
            )}
          </span>
        )}
      </div>
      {feedback && <p className={`hb-job-feedback hb-tone--${feedback.tone}`} role="status">{localize(feedback.text, locale)}</p>}
      {meta.cancellable && confirming === 'cancel' && (
        <div className="hb-actions hb-confirm" role="group" aria-describedby={idRef}>
          <span className="hb-text">{t('确定取消这个任务？', 'Cancel this task?', locale)}</span>
          <button ref={safeCancelRef} type="button" className="hb-btn" disabled={locked} onClick={onKeep}>{t('保留任务', 'Keep running', locale)}</button>
          <button type="button" className="hb-btn hb-btn--danger" disabled={locked} onClick={onCancel}>{t('确认取消', 'Confirm cancel', locale)}</button>
        </div>
      )}
      {job.state === 'uncertain' && job.needsReview === true && (reviewBlocked || confirming === 'reconcile' || scripted) && (
        <div className="hb-field">
          {reviewBlocked && <p className="hb-hint">{job.backgroundActive === true
            ? locale === 'en'
              ? <><strong className="hb-strong">Background subagent is still running</strong>; do not resend.</>
              : <><strong className="hb-strong">会话的后台子任务还在运行</strong>，请勿重发。</>
            : job.stopping
              ? t('还在等待停止确认，停下后才能继续。', 'Waiting for stop confirmation; resume once it stops.', locale)
              : t('会话可用且空闲后才能继续。', 'Session must be available and idle before resuming.', locale)}</p>}
          {confirming === 'reconcile' ? (
            <div className="hb-field" role="group" aria-describedby={reviewRef}>
              <p className="hb-hint" id={reviewRef}>
                {locale === 'en' ? (
                  <>
                    Confirm task{started !== '' ? ` (${localize(started, 'en')}, ` : ' '}
                    <code className="hb-mono" title={job.id}>
                      {job.id.length > 12 ? <>{job.id.slice(0, 8)}<span className="hb-job-id-rest">{job.id.slice(8)}</span></> : job.id}
                    </code>
                    {started !== '' ? ') has stopped? This only lifts the pause and will not resend the original task.' : ' has stopped? This only lifts the pause and will not resend the original task.'}
                  </>
                ) : (
                  <>
                    确认{started !== '' ? ` ${started}的这笔（` : '任务 '}
                    <code className="hb-mono" title={job.id}>
                      {job.id.length > 12 ? <>{job.id.slice(0, 8)}<span className="hb-job-id-rest">{job.id.slice(8)}</span></> : job.id}
                    </code>
                    {started !== '' ? '）已停止？只解除暂停，不会重发原任务。' : ' 已停止？只解除暂停，不会重发原任务。'}
                  </>
                )}
              </p>
              <div className="hb-actions">
                <button ref={safeReconcileRef} type="button" className="hb-btn" disabled={locked} onClick={onKeep}>{t('暂不解除', 'Not yet', locale)}</button>
                <button type="button" className="hb-btn hb-btn--primary" disabled={locked || reviewBlocked}
                  aria-describedby={reviewRef}
                  onClick={e => {
                    // Only the person who checked DSH lifts the pause; a scripted click never does.
                    if (strict && !byPerson(e)) {
                      setScripted(true)
                      onKeep()
                      return
                    }
                    setScripted(false)
                    onReconcile()
                  }}>
                  {t('我看过了，已停止', 'Verified, it stopped', locale)}
                </button>
              </div>
            </div>
          ) : null}
          {scripted && <p className="hb-error-text" role="alert">{t('只有你亲手点击才能解除暂停。', 'Only a manual click by you can lift the pause.', locale)}</p>}
        </div>
      )}
    </li>
  )
}

function RouteInfo({ route, live, previousFields, locale }: { route?: RouteView; live: boolean; previousFields?: RouteFields; locale: UiLocale }) {
  const fields = route === undefined ? previousFields : routeFields(route)
  if (fields === undefined) return (
    <Section title={t('智能路由（只读）', 'Smart routing (read-only)', locale)} className="hb-route">
      <p className="hb-hint">{t('暂未读到线路状态。', 'Route status not available yet.', locale)}</p>
    </Section>
  )
  const active = typeof route?.active === 'string' ? route.active : ''
  const receipt = route?.lastReceipt
  const receiptState = receipt ? new Map([['ok', '已完成'], ['refused', '被拒绝'], ['cancelled', '已取消']]).get(receipt.state) ?? '待核实' : ''
  return (
    <Section title={t('智能路由（只读）', 'Smart routing (read-only)', locale)} className="hb-route">
      <dl className="hb-kv hb-kv--pairs">
        <dt className="hb-k">{t('模式', 'Mode', locale)}</dt>
        <dd className="hb-v">{route ? localize(modeText(route.mode), locale) : t('未核实', 'Unverified', locale)}</dd>
        {fields.protocol === undefined ? <>
          <dt className="hb-k">{t('当前线路', 'Current route', locale)}</dt>
          <dd className="hb-v">{!route ? t('未核实', 'Unverified', locale) : active ? localize(ROUTES.get(active) ?? redact(active, 64), locale) : t('暂未选择', 'Not selected', locale)}</dd>
        </> : <>
          <dt className="hb-k">{t('在途', 'Active', locale)}</dt>
          <dd className="hb-v">{!route ? t('未核实', 'Unverified', locale) : active ? redact(active, 64) : fields.protocol === 1 ? t('无', 'None', locale) : t('旧版本未报告', 'Not reported by older version', locale)}</dd>
          <dt className="hb-k">{t('最近派发', 'Last used', locale)}</dt>
          <dd className="hb-v">{!route ? t('未核实', 'Unverified', locale) : typeof route.lastUsed === 'string' ? redact(route.lastUsed, 64) : fields.protocol === 1 ? t('本次启动后暂无', 'None since launch', locale) : t('尚未记录', 'Not recorded', locale)}</dd>
          {fields.receipt && <>
            <dt className="hb-k">{t('上次回执', 'Last receipt', locale)}</dt>
            <dd className="hb-v">{receipt ? <>{receipt.endpointId
              ? redact(receipt.endpointId, 64)
              : localize(ROUTES.get(receipt.route) ?? redact(receipt.route, 64), locale)} · {
              receipt.state === 'refused' ? t('被拒绝', 'Refused', locale) : localize(receiptState, locale)
            }</> : t('未核实', 'Unverified', locale)}</dd>
          </>}
        </>}
        {pickedText((route as { picked?: unknown } | undefined)?.picked, route?.mode) !== '' && (
          <>
            <dt className="hb-k">{t('改线', 'Override', locale)}</dt>
            <dd className="hb-v">{localize(pickedText((route as { picked?: unknown } | undefined)?.picked, route?.mode), locale)}</dd>
          </>
        )}
        {fields.fixed && (
          <>
            <dt className="hb-k">{t('固定线路', 'Fixed route', locale)}</dt>
            <dd className="hb-v">{route?.fixed ? localize(ROUTES.get(route.fixed) ?? redact(route.fixed, 64), locale) : t('未核实', 'Unverified', locale)}</dd>
          </>
        )}
        {!live && route?.budget && (
          <>
            <dt className="hb-k">{t('付费额度', 'Paid budget', locale)}</dt>
            <dd className="hb-v">{route.budget.active ? t(`已授权 · 可用 ${money(route.budget.available)}`, `Authorized · ${money(route.budget.available)} left`, locale) : t('未授权', 'Not authorized', locale)}</dd>
          </>
        )}
      </dl>
    </Section>
  )
}

/**
 * What is left of each subscription. Go reports how much of a window is used, so what is left is
 * 100 − percent; Ollama reports its included balance (and allowance). A missing field says so, a
 * real zero shows as 0, and a reading that is no longer current is marked expired, never available.
 */
type DisplayMeter = MeterModel & {
  itemKey: string
  moreEntries?: DisplayMeter[]
}

function summarizeGroupAccounts(own: readonly Record<string, unknown>[], each: readonly DisplayMeter[]): Reading | undefined {
  const exhaustedCount = own.filter(a => isRecord(a.meter) && meterIsExhausted(a.meter)).length
  if (exhaustedCount === own.length) return { text: '已用完', tone: 'warn' }
  if (exhaustedCount > 0) {
    const others = each.filter((_, idx) => !(isRecord(own[idx]?.meter) && meterIsExhausted(own[idx]!.meter as Record<string, unknown>)))
    const otherIssue = summarizeFolded(others)
    return otherIssue
      ? { text: `${exhaustedCount}/${own.length} 已用完 · ${otherIssue.text}`, tone: otherIssue.tone }
      : { text: `${exhaustedCount}/${own.length} 已用完`, tone: 'warn' }
  }
  return summarizeFolded(each)
}

function summarizeMoreAccounts(rest: readonly DisplayMeter[]): Reading | undefined {
  const problem = summarizeFolded(rest)
  if (problem !== undefined) return problem
  const allHealthy = rest.every(m => !m.stale && !m.historical && (m.status === undefined || m.status.tone === 'ok'))
  if (allHealthy) {
    const remains = rest
      .map(m => tightestRow(m.rows)?.remaining)
      .filter((n): n is number => n !== undefined && Number.isFinite(n))
    return remains.length > 0
      ? { text: `都可用 · 最少剩 ${remainingText(Math.min(...remains))}`, tone: 'muted' }
      : { text: '都可用', tone: 'muted' }
  }
  const warnCount = rest.filter(m => m.status?.tone === 'warn').length
  if (warnCount > 0) return { text: `${warnCount} 个暂不可用`, tone: 'warn' }
  const staleCount = rest.filter(m => m.stale).length
  if (staleCount > 0) return { text: `${staleCount} 个待刷新`, tone: 'muted' }
  return undefined
}

function UsageInfo({ route, live, now, sectionRef, readFailed, history, narrow, locale }: {
  route?: RouteView; live: boolean; now: number; sectionRef: RefObject<HTMLElement | null>
  readFailed: boolean; history?: Record<string, unknown>; narrow: boolean; locale: UiLocale
}) {
  // The real bridge shows only what the subscription returned: data marked as
  // simulated is withheld there, and no paid budget or estimated cost is shown.
  const withheld = live && route !== undefined && routeSimulated(route)
  const source = readFailed ? history : route?.meters
  const listedSubs = (route as { subscriptionRoutes?: unknown } | undefined)?.subscriptionRoutes
  const subSet = Array.isArray(listedSubs) && listedSubs.every(x => typeof x === 'string') ? new Set(listedSubs) : null
  const isSubEntry = (key: string, value: unknown): boolean => {
    if (!live) return true
    if (isRecord(value) && value.billing === 'payg') return false
    if (PAYG_ROUTE_IDS.has(key)) return false
    if (subSet !== null) return subSet.has(key)
    return isRecord(value) ? isSubscriptionMeterEntry(key, value) : !PAYG_ROUTE_IDS.has(key)
  }
  const entries = !withheld && isRecord(source)
    ? Object.entries(source).filter(([key, value]) => !METER_FLAGS.has(key) && isSubEntry(key, value)).slice(0, 16)
    : []
  if (!live && entries.length === 0) return null
  // Several accounts on one subscription (0.2.20 Hosts send route.accounts): always show a route header for
  // 2+ accounts; keep Smart Flash order for 2 accounts, and only sort 3+ to pick the most urgent top row.
  const listed = (route as { accounts?: unknown } | undefined)?.accounts
  const accounts = !withheld && !readFailed && Array.isArray(listed)
    ? listed.filter(a => isRecord(a) && typeof a.route === 'string' && isSubEntry(a.route, a.meter)).slice(0, 32)
    : []
  const meters = entries.flatMap(([key, value]): DisplayMeter[] => {
    const own = accounts.filter(a => a.route === key)
    if (own.length < 2) return [{ ...meterModel(key, value, live, now, readFailed), itemKey: `route:${key}` }]
    // A read-only connection gets no account names; Smart Flash's internal default group label becomes the route name.
    const routeName = ROUTES.get(key) ?? redact(key, 24)
    const seenKey = new Map<string, number>()
    const each: DisplayMeter[] = own.map((a, i) => {
      const rawLabel = typeof a.label === 'string' ? a.label.trim() : ''
      const label = rawLabel === '' ? `${routeName} 账号 ${i + 1}`
        : rawLabel === '默认额度组' ? `${routeName} 默认账号`
        : redact(rawLabel, 32)
      const rawGroup = typeof a.group === 'string' ? a.group.trim() : ''
      const baseKey = rawGroup !== '' ? `acct:${key}:${rawGroup}:${label}` : `acct:${key}:${label}`
      const dup = seenKey.get(baseKey) ?? 0
      seenKey.set(baseKey, dup + 1)
      const itemKey = dup === 0 ? baseKey : `${baseKey}#${dup}`
      return { ...meterModel(key, a.meter, live, now), account: true, name: label, itemKey }
    })
    const groupRow: DisplayMeter = {
      itemKey: `group:${key}`,
      name: `${routeName} · ${own.length} 个账号`,
      status: summarizeGroupAccounts(own, each),
      rows: [], facts: [], stale: false, groupHeader: true,
    }
    if (each.length <= 2) return [groupRow, ...each]
    const top = [...each].sort((x, y) => meterPriority(x) - meterPriority(y)
      || (tightestRow(x.rows)?.remaining ?? 101) - (tightestRow(y.rows)?.remaining ?? 101))[0]!
    const rest = each.filter(m => m !== top)
    return [
      groupRow,
      top,
      {
        itemKey: `more:${key}`,
        name: `另 ${rest.length} 个账号`,
        status: summarizeMoreAccounts(rest),
        rows: [], facts: [], stale: false, account: true, moreEntries: rest,
      },
    ]
  })
  // Once any live meter came back, a subscription in use without one is named, not left out.
  const missing = live && entries.length > 0
    ? LIVE_ROUTES.filter(key => subSet?.has(key) !== false && !entries.some(([name]) => name === key)) : []
  const stale = meters.some(meter => meter.stale)
  const picked = pickedText((route as { picked?: unknown } | undefined)?.picked, route?.mode)
  return (
    <Section title={t('订阅剩余', 'Subscriptions', locale)} className="hb-usage" sectionRef={sectionRef} focusable={live}
      aside={route && <span className="hb-route-line">{localize(routeLine(route), locale)}</span>}>
      {live && !withheld && !readFailed && route?.officialBalanceEnabled === true && route?.officialBalanceServesT3 !== false && (
        <p className="hb-banner hb-tone--warn" data-hb="official-notice" role="note">
          {t('官方余额已开启，T3 任务可能扣费。只用订阅请在 Smart Flash 关闭官方余额。', 'Official Balance is enabled; T3 tasks may incur pay-as-you-go charges. Turn off Official Balance in Smart Flash to use subscriptions only.', locale)}
        </p>
      )}
      {picked !== '' && <p className="hb-hint" data-hb="route-picked">{localize(picked, locale)}</p>}
      {(meters.length > 0 || missing.length > 0) && (
        <ul className="hb-meters">
          {meters.map(meter => <MeterItem key={meter.itemKey} meter={meter} narrow={narrow || meter.account === true} locale={locale} />)}
          {missing.map(key => (
            <MeterItem key={`missing:${key}`} narrow={narrow} locale={locale} meter={{
              itemKey: `missing:${key}`,
              name: ROUTES.get(key) ?? key, status: { text: '未返回用量', tone: 'muted' }, rows: [], facts: [], stale: false,
            }} />
          ))}
        </ul>
      )}
      {readFailed && (
        <p className="hb-hint">
          <strong className="hb-usage-error">{t('读取失败 · 点 ↻ 重试', 'Read failed · Click ↻ to retry', locale)}</strong>
          {meters.length > 0 ? t('（灰色为上次读数）', ' (grey shows previous reading)', locale) : ''}
        </p>
      )}
      {live && !readFailed && (withheld || meters.length === 0 || stale) && (
        <p className="hb-hint">
          {withheld ? t('这份用量没经订阅服务核实，先不显示。', 'Usage reading was not verified by the subscription service and is hidden.', locale)
            : subSet?.size === 0 ? t('没有订阅账号，任务都走官方余额。', 'No subscription accounts configured; tasks use Official Balance.', locale)
            : meters.length === 0 ? t('订阅服务还没返回用量。', 'Subscription service has not returned usage yet.', locale)
            : t('灰色为上次读数，选路前自动重查，也可点 ↻ 刷新。', 'Grey shows previous readings; re-checked automatically before routing, or click ↻ to refresh.', locale)}
        </p>
      )}
    </Section>
  )
}

function MeterItem({ meter, narrow, locale }: { meter: DisplayMeter; narrow: boolean; locale: UiLocale }) {
  const [expanded, setExpanded] = useState(false)
  const detailId = useId()
  if (meter.groupHeader) {
    return (
      <li className="hb-meter hb-meter--group">
        <div className="hb-meter-head">
          <span className="hb-meter-group-name">{localize(meter.name, locale)}</span>
          {meter.status && <Chip tone={meter.status.tone ?? 'muted'}>{localize(meter.status.text, locale)}</Chip>}
        </div>
      </li>
    )
  }
  if (meter.moreEntries && meter.moreEntries.length > 0) {
    const summaryTone = meter.status?.tone === 'err' ? ' hb-tone--err'
      : meter.status?.tone === 'warn' ? ' hb-tone--warn' : ''
    return (
      <li className="hb-meter">
        <button
          type="button"
          className="hb-meter-compact"
          aria-expanded={expanded}
          aria-controls={expanded ? detailId : undefined}
          onClick={() => setExpanded(v => !v)}
        >
          <span className="hb-meter-compact-text">
            <span className="hb-meter-compact-name">{localize(meter.name, locale)}</span>
            {!expanded && meter.status && (
              <>
                {' '}
                <span className={`hb-meter-compact-meta${summaryTone}`}>· {localize(meter.status.text, locale)}</span>
              </>
            )}
          </span>
          <span className="hb-meter-compact-caret" aria-hidden="true" />
        </button>
        {expanded && (
          <ul className="hb-meter-expand hb-meters" id={detailId}>
            {meter.moreEntries.map(sub => <MeterItem key={sub.itemKey} meter={sub} narrow locale={locale} />)}
          </ul>
        )}
      </li>
    )
  }
  const dimmed = meter.stale || meter.historical === true
  const tight = narrow ? tightestRow(meter.rows) : undefined
  const canExpand = narrow && (meter.rows.length > 0 || meter.facts.length > 0 || meter.checked !== undefined)

  if (narrow) {
    if (!canExpand) {
      const metaTone = meter.status?.tone === 'err' ? ' hb-tone--err'
        : meter.status?.tone === 'warn' ? ' hb-tone--warn' : ''
      return (
        <li className={dimmed ? 'hb-meter hb-meter--stale' : 'hb-meter'}>
          <div className="hb-meter-compact hb-meter-compact--plain">
            <span className="hb-meter-compact-text">
              <span className="hb-meter-compact-name">{localize(meter.name, locale)}</span>
              {meter.status && <>{' '}<span className={`hb-meter-compact-meta${metaTone}`}>· {localize(meter.status.text, locale)}</span></>}
            </span>
          </div>
        </li>
      )
    }
    // A used-up quota says 「已用完」 (with recovery time if known); never 「0% · 待刷新」 or 「已用完」 on read failure.
    const isReadFailStatus = (meter.status?.text ?? '').startsWith('读取失败') || /^(?:Read failed|Failed to read)/i.test(meter.status?.text ?? '')
    const exhausted = !dimmed && !isReadFailStatus && (tight?.remaining === 0 || /^已用完|^Exhausted/i.test(meter.status?.text ?? ''))
    // A limit, a refused key, protection line, fault or failed read outranks the window's reset time.
    const problem = !exhausted && !dimmed && (meter.status?.tone === 'warn' || meter.status?.tone === 'err') ? meter.status : undefined
    const tail = exhausted ? (meter.recovery ? `已用完 · ${meter.recovery}` : '已用完')
      : problem ? problem.text : tight ? compactTail(meter, tight) : meter.status?.text ?? ''
    const tailTone = exhausted ? 'warn' : problem?.tone
    const low = !dimmed && !isReadFailStatus && (
      tight?.remaining !== undefined ? tight.remaining < 25 : tight?.tone === 'warn'
    )
    return (
      <li className={dimmed ? 'hb-meter hb-meter--stale' : 'hb-meter'}>
        <button
          type="button"
          className="hb-meter-compact"
          aria-expanded={expanded}
          aria-controls={expanded ? detailId : undefined}
          onClick={() => setExpanded(v => !v)}
        >
          <span className="hb-meter-compact-text">
            <span className="hb-meter-compact-name">{localize(meter.name, locale)}</span>
            {tight && !exhausted && (
              <>
                {' '}
                <span className={low ? 'hb-meter-compact-val hb-tone--warn' : 'hb-meter-compact-val'}>
                  {tight.srPrefix && <span className="hb-meter-prefix">{localize(tight.srPrefix, locale)}</span>}
                  {localize(tight.value, locale)}
                </span>
              </>
            )}
            {tail !== '' && <>{' '}<span className={tailTone ? `hb-meter-compact-meta hb-tone--${tailTone}` : 'hb-meter-compact-meta'}>· {localize(tail, locale)}</span></>}
          </span>
          <span className="hb-meter-compact-caret" aria-hidden="true" />
        </button>
        {expanded && (
          <div className="hb-meter-expand" id={detailId}>
            {(meter.status || meter.checked) && (
              <div className="hb-meter-head">
                {meter.status && <Chip tone={meter.status.tone ?? 'muted'}>{localize(meter.status.text, locale)}</Chip>}
                {meter.checked && <span className="hb-meter-time">{localize(meter.checked, locale)}</span>}
              </div>
            )}
            {meter.rows.length > 0 && (
              <ul className="hb-meter-rows">
                {meter.rows.map(row => (
                  <li className={row.tone ? `hb-meter-row hb-tone--${row.tone}` : 'hb-meter-row'} key={row.key}>
                    <span className="hb-meter-label">{localize(row.label, locale)}</span>{' '}
                    {row.remaining !== undefined && <Bar remaining={row.remaining} />}
                    <span className="hb-meter-value">
                      {row.srPrefix && <span className="hb-meter-prefix">{localize(row.srPrefix, locale)}</span>}
                      {localize(row.value, locale)}
                    </span>
                    {row.note && <>{' '}<span className="hb-meter-note">{localize(row.note, locale)}</span></>}
                  </li>
                ))}
              </ul>
            )}
            {meter.facts.length > 0 && (
              <p className="hb-meter-facts">
                {meter.facts.map((fact, i) => (
                  <span className={fact.tone ? `hb-meter-fact hb-tone--${fact.tone}` : 'hb-meter-fact'} key={`${i}:${fact.text}`}>
                    {i > 0 && <span className="hb-meter-separator" aria-hidden="true"> · </span>}{localize(fact.text, locale)}
                  </span>
                ))}
              </p>
            )}
          </div>
        )}
      </li>
    )
  }

  return (
    <li className={dimmed ? 'hb-meter hb-meter--stale' : 'hb-meter'}>
      <div className="hb-meter-head">
        <span className="hb-meter-name">{localize(meter.name, locale)}</span>
        {meter.status && <Chip tone={meter.status.tone ?? 'muted'}>{localize(meter.status.text, locale)}</Chip>}
        {meter.checked && <span className="hb-meter-time">{localize(meter.checked, locale)}</span>}
      </div>
      {meter.rows.length > 0 && (
        <ul className="hb-meter-rows">
          {meter.rows.map(row => (
            <li className={row.tone ? `hb-meter-row hb-tone--${row.tone}` : 'hb-meter-row'} key={row.key}>
              <span className="hb-meter-label">{localize(row.label, locale)}</span>{' '}
              {row.remaining !== undefined && <Bar remaining={row.remaining} />}
              <span className="hb-meter-value">
                {row.srPrefix && <span className="hb-meter-prefix">{localize(row.srPrefix, locale)}</span>}
                {localize(row.value, locale)}
              </span>
              {row.note && <>{' '}<span className="hb-meter-note">{localize(row.note, locale)}</span></>}
            </li>
          ))}
        </ul>
      )}
      {meter.facts.length > 0 && (
        <p className="hb-meter-facts">
          {meter.facts.map((fact, i) => (
            <span className={fact.tone ? `hb-meter-fact hb-tone--${fact.tone}` : 'hb-meter-fact'} key={`${i}:${fact.text}`}>
              {i > 0 && <span className="hb-meter-separator" aria-hidden="true"> · </span>}{localize(fact.text, locale)}
            </span>
          ))}
        </p>
      )}
    </li>
  )
}

/** What is left, as a bar; the number beside it is what screen readers get. */
function Bar({ remaining }: { remaining: number }) {
  const level = remaining < 25 ? 'warn' : 'ok'
  return (
    <span className={`hb-bar hb-bar--${level}`} aria-hidden="true">
      <span className="hb-bar-fill" style={{ width: `${clampPercent(remaining)}%` }} />
    </span>
  )
}

const INTRO_KEY = 'harness-bridge:parallel-intro-0219'

function introSeen(): boolean {
  try { return globalThis.localStorage?.getItem(INTRO_KEY) === '1' } catch { return true }
}

function markIntroSeen() {
  try { globalThis.localStorage?.setItem(INTRO_KEY, '1') } catch { /* private mode: the line shows again next time */ }
}

function ParallelControl({ value, pending, error, available, effective, locked, refreshing, locale, onChange }: {
  value: { enabled: boolean; max: number }; pending: boolean; error: string | null; available: boolean
  effective: number | undefined; locked: boolean; refreshing: boolean; locale: UiLocale
  onChange: (next: { enabled: boolean; max: number }) => void
}) {
  const hintId = useId()
  const maxId = useId()
  const switchRef = useRef<HTMLInputElement>(null)
  return (
    <div className="hb-parallel" role="group" aria-label={t('同时派多笔', 'Parallel tasks', locale)} aria-describedby={hintId} aria-busy={pending || undefined}>
      <div className="hb-parallel-row">
        <label className="hb-switch-label">
          <input ref={switchRef} type="checkbox" role="switch" className="hb-switch hb-parallel-switch" checked={value.enabled}
            disabled={locked && !pending && !(refreshing && value.enabled)} aria-disabled={pending || undefined}
            onChange={e => { if (!pending) onChange({ enabled: e.currentTarget.checked, max: value.max }) }} />
          <span>{t('T3 可以同时派多笔', 'Allow T3 to run parallel tasks', locale)}</span>
        </label>
        <label className="hb-parallel-max-label" htmlFor={maxId}>{t('最多', 'Up to', locale)}</label>
        <select id={maxId} className="hb-select hb-parallel-max" value={value.max} aria-label={t('最多几个工作会话', 'Max work sessions', locale)}
          disabled={!value.enabled || (locked && !pending)} aria-disabled={pending || undefined}
          onChange={e => { if (!pending) onChange({ enabled: value.enabled, max: Number(e.currentTarget.value) }) }}>
          {parallelChoices(value.max).map(n => <option key={n} value={n}>{localize(parallelLabel(n), locale)}</option>)}
        </select>
        <span>{t('个工作会话', 'work sessions', locale)}</span>
      </div>
      <p className="hb-hint" id={hintId}>
        {pending ? t('正在保存…', 'Saving…', locale)
          : value.enabled ? t('会自动新建会话，权限和当前会话一样，随时可关。同时跑得越多，订阅额度用得越快。', 'Opens work sessions automatically with the same permissions; toggle off anytime. More concurrent tasks consume subscription quota faster.', locale)
          : t('已关闭：T3 只在当前会话里一笔一笔做。', 'Off: T3 runs tasks one at a time in this session.', locale)}
        {!pending && value.enabled && !available && t(' 只对记住本机、可发单的连接生效。', ' Applies only to remembered connections with send permission.', locale)}
        {!pending && value.enabled && available && effective !== undefined && effective < value.max
          && localize(parallelNow(value.max, effective), locale)}
      </p>
      {error && <p className="hb-error-text" role="alert">{localize(error, locale)}</p>}
    </div>
  )
}

/** One switch for this machine's remembered connection: T3 opens work sessions in folders it names itself. */
function FoldersControl({ value, pending, error, locked, parallel, available, locale, onChange }: {
  value: boolean; pending: boolean; error: string | null; locked: boolean; parallel: boolean; available: boolean; locale: UiLocale
  onChange: (next: boolean) => void
}) {
  const hintId = useId()
  // Off can always be reached; on needs the work sessions it is about.
  const blocked = !value && !parallel
  return (
    <div className="hb-parallel" role="group" aria-label={t('T3 自己选文件夹', 'Let T3 choose folders', locale)} aria-busy={pending || undefined}>
      <div className="hb-parallel-row">
        <label className="hb-switch-label">
          <input type="checkbox" role="switch" className="hb-switch hb-folders-switch" checked={value} aria-describedby={hintId}
            disabled={(locked && !pending) || blocked} aria-disabled={pending || undefined}
            onChange={e => { if (!pending) onChange(e.currentTarget.checked) }} />
          <span>{t('T3 可以自己选文件夹', 'Allow T3 to pick folders', locale)}</span>
        </label>
      </div>
      <p className="hb-hint" id={hintId}>
        {pending ? t('正在保存…', 'Saving…', locale)
          : blocked ? t('要先打开上面的「T3 可以同时派多笔」。', 'Enable "Allow T3 to run parallel tasks" above first.', locale)
          : value ? t('T3 派活时自己指定文件夹、自己开新会话，不用再输码或换绑。它只能改那个文件夹里的文件，碰不到你自己的会话。关掉时，桥接器会请求停止在这些文件夹里运行的任务。', 'T3 can specify a folder and open a new work session without re-pairing or switching sessions. It can only access that folder and cannot touch your own sessions. Turning this off requests stopping tasks in those folders.', locale)
          : t('已关闭：新会话只能用当前会话的文件夹。打开一次就行，以后换会话也不用再开。', 'Off: new work sessions use only this session\'s folder. Turn on once to keep it across sessions.', locale)}
        {!pending && value && !available && t(' 只对记住本机、可发单的连接生效。', ' Applies only to remembered connections with send permission.', locale)}
      </p>
      {error && <p className="hb-error-text" role="alert">{localize(error, locale)}</p>}
    </div>
  )
}

function byPerson(event: Gesture): boolean {
  return event.nativeEvent.isTrusted
}

function isImeKey(event: KeyboardEvent): boolean {
  return event.nativeEvent.isComposing || event.key === 'Process' || event.keyCode === 229
}

/** Controls whose own Home/End key edits a caret or moves selection inside the control. */
function keepsHomeEnd(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false
  if (target.isContentEditable) return true
  const tag = target.tagName
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true
  const role = target.getAttribute('role')
  if (role && /^(?:textbox|searchbox|combobox|listbox|menu|menubar|radiogroup|radio|slider|spinbutton|tab|tablist|tree|grid)$/i.test(role)) {
    return true
  }
  return false
}

/** Focus fell to the page (its element was removed), out of reach of the dialog's keys. */
function focusLost(): boolean {
  const active = document.activeElement
  return active === null || active === document.body || active === document.documentElement
}

/** A remaining enabled button inside a visible task row, preferring its footer actions. */
function rowFallbackButton(row: HTMLElement | null): HTMLElement | null {
  if (!row || !row.isConnected || row.hidden || row.closest('[hidden]')) return null
  return row.querySelector<HTMLElement>('.hb-job-foot button:not(:disabled)')
    ?? row.querySelector<HTMLElement>('.hb-job-open:not(:disabled)')
    ?? row.querySelector<HTMLElement>('button:not(:disabled)')
}
