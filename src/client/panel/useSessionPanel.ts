/**
 * SessionPanel state orchestration, derived view-models, memoized job projection,
 * render-safe snapshot tracking (zero double-render), and stable callbacks for child sections.
 */
import { useCallback, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { getUiLocale, localize, subscribeUiLocale, t } from '../i18n.ts'
import { DEVICE_CLEANUP, normalizeReasonCode, sessionReason } from '../panel-errors.ts'
import {
  ACTIVE_STATES,
  BATCH_UNCONFIRMED,
  JOB_PREVIEW,
  acceptBlockReason,
  cleanableWorkerCount,
  connectedSessionProfiles,
  pairingNeedsOwner,
  connectionChip,
  enableBlockReason,
  endedLink,
  heldUsage,
  humanSessionName,
  inWorker,
  isHostDiagnostics,
  isLiveModel,
  jobMeta,
  linkKey,
  maySend,
  parallelOf,
  batchEffect, placeOf,
  projectJobs,
  pruneBatchReview,
  rememberGrantKey,
  reviewBlocked,
  startedText,
  stillAllowedActions,
  taskEndpoint,
  taskLoad,
  workerAccess,
  type BatchReview,
  type BatchReviewTarget,
  type BridgeJob,
  type BridgeView,
  type Cancel,
  type CopyResult,
  type DisconnectCause,
  type Disclosure,
  type JobAction,
} from '../panel-jobs.ts'
import { clock, linesDown, waitReasonText, type UsageSnapshot } from '../panel-meters.ts'
import { traceErrorLabel } from '../trace-model.ts'
import {
  focusAndScroll,
  introSeen,
  markIntroSeen,
  type BridgePanelProps,
  type ManageConfirm,
  type PanelNotice,
  type RememberStep,
} from './PanelPrimitives.tsx'
import { useHeldNotice, usePanelActions, type ConnTrackState } from './usePanelActions.ts'
import { usePanelChrome } from './usePanelChrome.ts'

export { ReadDiscardedError } from './usePanelActions.ts'

export function useSessionPanel({
  view, send, close, refreshError, openSession, openSettings, sessionTitle, subagentsOf,
}: BridgePanelProps) {
  const locale = useSyncExternalStore(subscribeUiLocale, getUiLocale, getUiLocale)
  const titleId = useId()
  const batchHintId = useId()
  const manageId = useId()
  const panelRef = useRef<HTMLElement>(null)
  const jobsSectionRef = useRef<HTMLElement>(null)
  const usageSectionRef = useRef<HTMLElement>(null)
  const hostDetailsRef = useRef<HTMLDetailsElement>(null)
  const manageToggleRef = useRef<HTMLButtonElement>(null)
  const manageBackRef = useRef<HTMLButtonElement>(null)
  const footerCloseRef = useRef<HTMLButtonElement>(null)
  const batchCancelRef = useRef<HTMLButtonElement>(null)
  const batchTriggerRef = useRef<HTMLButtonElement>(null)
  const manageCancelRef = useRef<HTMLButtonElement>(null)
  const revokeBtnRef = useRef<HTMLButtonElement>(null)
  const disableBtnRef = useRef<HTMLButtonElement>(null)
  const queueToggleRef = useRef<HTMLButtonElement>(null)
  const cleanupToggleRef = useRef<HTMLButtonElement>(null)
  const cleanupCancelRef = useRef<HTMLButtonElement>(null)
  const findButtonRef = useRef<HTMLButtonElement>(null)
  const findInputRef = useRef<HTMLInputElement>(null)
  const findComposingRef = useRef(false)
  const manualDisconnectRef = useRef(false)
  const refocusRef = useRef(false)
  const queueFocusRef = useRef<'expanded' | 'collapsed' | null>(null)
  const prevWaitsRef = useRef<Map<string, string> | null>(null)

  const live = view.simulation === false
  const host = isHostDiagnostics(view.host) ? view.host : undefined
  const parallel = parallelOf(view)

  const [running, setRunning] = useState<string | null>(null)
  const [notice, setNotice] = useState<PanelNotice | null>(null)
  const [readSeq, setReadSeq] = useState(0)
  const [cancels, setCancels] = useState<ReadonlyMap<string, Cancel>>(() => new Map())
  const [confirming, setConfirming] = useState<JobAction | null>(null)
  const [batchConfirm, setBatchConfirm] = useState<BatchReview | null>(null)
  const [unconfirmedView, setUnconfirmedView] = useState<BridgeView | null>(null)
  const [failedCleanupView, setFailedCleanupView] = useState<BridgeView | null>(null)
  const [batchScripted, setBatchScripted] = useState(false)
  const [manageConfirm, setManageConfirm] = useState<ManageConfirm | null>(null)
  const [manageOpen, setManageOpen] = useState(false)
  const [rememberStep, setRememberStep] = useState<RememberStep>('idle')
  const [showAll, setShowAll] = useState(false)
  const [showQueue, setShowQueue] = useState(false)
  const [waitAnnouncement, setWaitAnnouncement] = useState('')
  const [parallelDraft, setParallelDraft] = useState<{ enabled: boolean; max: number } | null>(null)
  const [parallelError, setParallelError] = useState<string | null>(null)
  const [foldersDraft, setFoldersDraft] = useState<boolean | null>(null)
  const [foldersError, setFoldersError] = useState<string | null>(null)
  const [cleanupAsk, setCleanupAsk] = useState(false)
  const [intro, setIntro] = useState(() => parallel?.enabled === true && !introSeen())
  const [find, setFind] = useState<string | null>(null)
  const [findText, setFindText] = useState('')
  const [focusedJob, setFocusedJob] = useState<string>()
  const [openTraces, setOpenTraces] = useState<readonly string[]>([])
  const [disclosed, setDisclosed] = useState<Readonly<Record<Disclosure, boolean>>>(() => ({
    details: false, host: host !== undefined && !host.flashAvailable, rules: false,
  }))
  const [readResult, setReadResult] = useState<{ view: BridgeView; error?: string } | null>(null)

  useEffect(() => { if (intro) markIntroSeen() }, [intro])

  // Render-safe snapshot arrival tracker: replaces render-phase `setReceived(...)` to eliminate 2s double renders.
  const snapRef = useRef<{ view: BridgeView; at: number; usage: UsageSnapshot | undefined } | null>(null)
  if (snapRef.current === null) {
    snapRef.current = { view, at: Date.now(), usage: heldUsage(view, host) }
  } else if (snapRef.current.view !== view) {
    snapRef.current = { view, at: Date.now(), usage: heldUsage(view, host, snapRef.current.usage) }
  }
  const received = snapRef.current
  // Keep `now` stable during intra-second UI interactions (e.g. find typing) so memoized sections skip re-render,
  // while immediately picking up clock jumps >= 1s (including fake-timer advances on the same view reference).
  const wallNow = Date.now()
  const now = Math.abs(wallNow - received.at) >= 1000 ? wallNow : received.at

  // Synchronous state-consistency resets tied to host view transitions.
  if (failedCleanupView && failedCleanupView !== view) {
    setFailedCleanupView(null)
    if (view.remembered && !view.remember?.cleanupPending && notice?.text === DEVICE_CLEANUP + '。') setNotice(null)
  }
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
  useHeldNotice(notice, view, setNotice)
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
  const canManage = view.enabled || !!view.profileCount
  if (!canManage && manageOpen) setManageOpen(false)
  if ((!canManage || !manageOpen) && manageConfirm !== null) setManageConfirm(null)
  if (!view.enabled && batchConfirm !== null) setBatchConfirm(null)
  if (unconfirmedView && view !== unconfirmedView) {
    setUnconfirmedView(null)
    if (notice === BATCH_UNCONFIRMED) setNotice(null)
  }

  // Announce waiting-reason transitions once (without seconds) rather than on every 2s poll.
  useEffect(() => {
    const next = new Map<string, string>()
    for (const job of Array.isArray(view.jobs) ? view.jobs : []) {
      if (job.state === 'running' || job.state === 'queued') {
        const reason = waitReasonText(job.waiting)
        if (reason !== '') next.set(job.id, reason)
      }
    }
    const prev = prevWaitsRef.current
    prevWaitsRef.current = next
    if (prev === null) return
    for (const [id, reason] of next) {
      if (prev.get(id) !== reason) {
        setWaitAnnouncement(reason)
        return
      }
    }
  }, [view.jobs])

  const finding = find !== null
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
  const usageReadFailed = live && view.enabled && host?.flashAvailable === true && view.route === undefined
  const showUsage = view.route !== undefined || usageReadFailed

  const projected = useMemo(() => projectJobs({
    view, parallel, find, showQueue, showAll, focusedJob, confirmingId: confirming?.id, openTraces, traceErrorLabel,
  }), [view, parallel, find, showQueue, showAll, focusedJob, confirming?.id, openTraces, locale])
  const { byTime, shown, queuedJobs, workerShown, matches, queueFolded, listed, preview, folded } = projected

  // Hidden rows collapse TraceView, so drop hidden/evicted IDs from openTraces so closing search re-folds them.
  useEffect(() => {
    if (openTraces.length === 0) return
    const next = openTraces.filter(id => !folded.has(id) && !queueFolded.has(id) && shown.some(row => row.id === id))
    if (next.length !== openTraces.length) setOpenTraces(next)
  }, [openTraces, folded, queueFolded, shown])

  // What is said of T3's own connection goes by its own tasks, never by those of another remembered tool.
  const t3Jobs = useMemo(() => byTime.filter(job => job.profile === undefined), [byTime])
  const latestJob = t3Jobs[0]
  const lastSuccess = useMemo(() => t3Jobs.find(job => job.state === 'completed'), [t3Jobs])
  const lastEndpoint = lastSuccess && taskEndpoint(lastSuccess)
  const activeCount = useMemo(() => byTime.filter(job => ACTIVE_STATES.has(job.state)).length, [byTime])
  const linkedProfiles = connectedSessionProfiles(view).length > 0
  const unfinished = !view.connected && t3Jobs.some(job => ACTIVE_STATES.has(job.state))
  const reviewJobs = useMemo(() => byTime.filter(job => job.state === 'uncertain' && job.needsReview === true), [byTime])
  const reviewCount = reviewJobs.length, needsReview = reviewCount > 0, t3NeedsReview = reviewJobs.some(job => job.profile === undefined)
  const backgroundCount = useMemo(() => reviewJobs.filter(job => job.backgroundActive === true).length, [reviewJobs])
  const flashMissing = host !== undefined && host.flashAvailable === false
  const reconnectWhileBusy = view.enabled && view.busy && view.reason === 'busy'
  const down = useMemo(() => linesDown(view, now), [view, now, locale])
  const unconfigured = down?.kind === 'unconfigured'
  const parallelActive = Boolean(workerAccess(view) && parallel?.enabled && parallel.available !== false)
  const foldersActive = Boolean(parallelActive && parallel?.folders)
  const canParallelDispatch = Boolean(parallelActive && (parallel?.effective === undefined || parallel.effective > 0))
  const canShowLoad = (view.connected || remembered) && !needsReview
    && !(canSend && down)
    && (view.available || reconnectWhileBusy) && (activeCount > 0 || (parallel !== undefined && (parallel.running > 0 || parallel.queued > 0 || (parallel.stopping ?? 0) > 0)))
  const load = useMemo(() => (canShowLoad ? taskLoad(view) : []), [canShowLoad, view, locale])
  const activity = [
    needsReview && t('有待核实任务', 'Tasks need review', locale),
    activeCount > 0 && !load.length && t(`${activeCount} 个进行中`, `${activeCount} active`, locale),
  ].filter(Boolean).join(' · ')
  const firstShownId = shown.find(job => !folded.has(job.id))?.id

  // Track within-mount connected -> disconnected transitions.
  const ended = endedLink(view)
  const endedKey = linkKey(ended)
  const [connTrack, setConnTrack] = useState<ConnTrackState>(() => ({
    prev: view.connected, ever: view.connected, lastExpiresAt: remembered ? undefined : view.expiresAt,
    cause: ended?.reason ?? null, link: endedKey,
  }))
  const trackedExpiry = remembered ? undefined : view.expiresAt
  if (view.connected !== connTrack.prev || (view.connected && trackedExpiry !== connTrack.lastExpiresAt)) {
    if (view.connected) {
      manualDisconnectRef.current = false
      setConnTrack({ prev: true, ever: true, lastExpiresAt: trackedExpiry, cause: null })
    } else {
      const expired = !remembered && connTrack.lastExpiresAt !== undefined && now >= connTrack.lastExpiresAt
      const endedCleanly = !unfinished && latestJob?.state === 'completed'
      const cause: DisconnectCause = manualDisconnectRef.current ? 'manual'
        : ended ? ended.reason
        : expired ? 'expired'
        : endedCleanly ? 'ended-after-complete'
        : 'dropped'
      manualDisconnectRef.current = false
      setConnTrack({ prev: false, ever: connTrack.ever, lastExpiresAt: undefined, cause, link: endedKey })
    }
  } else if (ended !== undefined && endedKey !== connTrack.link) {
    setConnTrack({ ...connTrack, ever: true, cause: ended.reason, link: endedKey })
  }

  const liveModel = isLiveModel(view)
  const enableBlock = enableBlockReason({ view, flashMissing, down, live, liveModel })
  const acceptBlock = acceptBlockReason(view, reconnectWhileBusy)
  const modelName = `${view.provider || '—'} / ${view.model || '—'}`
  const expiredNow = !remembered && view.connected && typeof view.expiresAt === 'number' && view.expiresAt <= now
  const reasonInfo = useMemo(() => sessionReason(view.reason, live, flashMissing), [view.reason, live, flashMissing, locale])
  const connBadge = connectionChip({
    view, expiredNow, cause: connTrack.cause, jobCount: t3Jobs.length, needsReview, reviewCount,
    down, canParallelDispatch, flashMissing, reconnectWhileBusy, liveModel, live, hasLoad: load.length > 0, unfinished,
  })
  const reconnecting = !remembered && (connTrack.ever || connTrack.cause !== null || t3Jobs.length > 0)
    && (!linkedProfiles || pairingNeedsOwner(connTrack.cause, unfinished, t3NeedsReview))
  const stillAllowed = useMemo(
    () => stillAllowedActions({ view, remembered, manualActive, manualWithGrant, jobs: byTime }),
    [view, remembered, manualActive, manualWithGrant, byTime, locale],
  )
  const confirmedAt = clock(received.at, true)
  const failedRead = readError !== undefined && !refreshing
  const mainGrant = view.remember?.grant && !view.remember.grant.isCurrentSession ? view.remember.grant : undefined
  const otherRememberedGrant = !view.enabled && !view.workerOf ? mainGrant : undefined
  const otherMainName = otherRememberedGrant
    && humanSessionName(otherRememberedGrant.sessionLabel, otherRememberedGrant.sessionId, sessionTitle)
  const otherReviews = otherRememberedGrant?.pendingReviewCount ?? 0
  const needsCleanup = Boolean(live && !view.workerOf && !remembered && view.remember?.grant?.isCurrentSession
    && (!view.enabled || view.remember.cleanupPending))
  const rememberMounted = Boolean(live && view.remember && ((view.enabled && manageOpen) || needsCleanup))
  if (!rememberMounted && rememberStep !== 'idle') setRememberStep('idle')

  const reconcilableReviews = useMemo(() => reviewJobs.filter(job => !reviewBlocked(view, job)), [reviewJobs, view])
  if (confirming?.kind === 'reconcile' && !reconcilableReviews.some(job => job.id === confirming.id)) setConfirming(null)
  if (confirming?.kind === 'cancel' && !shown.some(job => job.id === confirming.id && jobMeta(job)?.cancellable === true)) setConfirming(null)
  if (batchConfirm && view.enabled && batchConfirm.binding !== view.reviewBatch) {
    setBatchConfirm(null)
    setNotice({ tone: 'warn', text: '连接已变化。请重新打开名单核实。', en: 'Connection changed. Reopen the review list to verify.' })
  } else if (batchConfirm && view.enabled && (!view.pending || requestId === seenRequest)) {
    const pruned = pruneBatchReview(batchConfirm, view, reviewJobs)
    if (pruned !== undefined) setBatchConfirm(pruned)
  }
  const batchHeld = batchConfirm?.items.filter(item => item.held) ?? []
  const batchReady = batchConfirm?.items.filter(item => !item.held) ?? []
  const batchResult = batchEffect(view, reviewJobs, batchReady)

  const cleanable = useMemo(() => cleanableWorkerCount(view, byTime), [view, byTime])
  if (cleanable === 0 && cleanupAsk) setCleanupAsk(false)
  const reportedTotal = typeof view.totalJobs === 'number' && Number.isSafeInteger(view.totalJobs) && view.totalJobs >= 0
    ? view.totalJobs : undefined
  const olderCount = Math.max(byTime.length, reportedTotal ?? 0) - shown.length
  const showJobs = view.enabled || shown.length > 0 || olderCount > 0 || cleanable > 0
  const wrongLiveModel = live && !liveModel && !flashMissing && (view.provider !== '' || view.model !== '')
  const bodyShowsReason = flashMissing || wrongLiveModel || unconfigured || (!view.available && !reconnectWhileBusy) || view.busy
  const quietStrip = !stale && !needsReview && readError === undefined && !activity && !connBadge.detail && batchConfirm === null
  const hostCanJump = host !== undefined && (
    flashMissing
    || normalizeReasonCode(view.reason ?? '') === 'capability-unavailable'
    || normalizeReasonCode(view.reason ?? '') === 'security-disabled'
    || host.capabilities.some(cap => !cap.available)
  )

  const shownRef = useRef(shown)
  shownRef.current = shown
  const foldedSizeRef = useRef(folded.size)
  foldedSizeRef.current = folded.size
  const openSessionRef = useRef(openSession)
  openSessionRef.current = openSession
  const closeRef = useRef(close)
  closeRef.current = close
  const viewRef = useRef(view)
  viewRef.current = view
  const reconcilableRef = useRef(reconcilableReviews)
  reconcilableRef.current = reconcilableReviews

  const openFind = useCallback(() => {
    setFind('')
    setFindText('')
  }, [])

  const closeFind = useCallback(() => {
    findComposingRef.current = false
    setFind(null)
    setFindText('')
    if (shownRef.current.length > JOB_PREVIEW) findButtonRef.current?.focus()
    else panelRef.current?.focus({ preventScroll: true })
  }, [])

  const chrome = usePanelChrome({
    view, panelRef, jobsSectionRef, manageToggleRef, manageBackRef, footerCloseRef,
    queueToggleRef, findButtonRef, findInputRef, batchCancelRef, batchTriggerRef,
    manageCancelRef, revokeBtnRef, disableBtnRef, cleanupToggleRef, cleanupCancelRef,
    refocusRef, queueFocusRef, running, manageOpen, rememberStep, manageConfirm,
    confirming, batchConfirm, cleanupAsk, finding, showQueue, showAll, focusedJob, firstShownId,
    onSetFocusedJob: setFocusedJob,
    onSetManageOpen: setManageOpen,
    onSetRememberStep: setRememberStep,
    onSetManageConfirm: setManageConfirm,
    onSetConfirming: setConfirming,
    onSetBatchConfirm: setBatchConfirm,
    onSetCleanupAsk: setCleanupAsk,
    onOpenFind: openFind,
    onCloseFind: closeFind,
  })

  const actions = usePanelActions({
    view, send, live, remembered, manualActive, needsCleanup, parallel, notice,
    batchConfirm, unconfirmedView, failedCleanupView, manualDisconnectRef, refocusRef,
    setRunning, setNotice, setReadSeq, setReadResult, setCancels, setConfirming,
    setBatchConfirm, setBatchScripted, setUnconfirmedView, setFailedCleanupView,
    setManageOpen, setManageConfirm, setCleanupAsk, setParallelDraft, setParallelError,
    setFoldersDraft, setFoldersError, setConnTrack,
  })

  const disclose = useCallback((which: Disclosure, open: boolean) => {
    setDisclosed(prev => prev[which] === open ? prev : { ...prev, [which]: open })
  }, [])

  const jumpToCurrent = useCallback(() => {
    focusAndScroll(jobsSectionRef.current?.querySelector<HTMLElement>('.hb-job:not([hidden])'))
  }, [])

  const jumpToHost = useCallback(() => {
    disclose('host', true)
    requestAnimationFrame(() => focusAndScroll(hostDetailsRef.current))
  }, [disclose])

  const openMain = useCallback((sessionId: string) => {
    if (openSessionRef.current?.(sessionId)) closeRef.current(false)
    else setNotice({
      tone: 'err',
      text: '没能打开这个会话。可在 DSH 左侧会话列表里找到它。',
      en: 'Could not open this session. Find it in the DSH session list on the left.',
    })
  }, [])

  const openConversationFor = useCallback((job: BridgeJob) => {
    if (inWorker(job) && openSessionRef.current && job.sessionId) {
      if (openSessionRef.current(job.sessionId)) closeRef.current(false)
      else setNotice({
        tone: 'err',
        text: '没能打开这个会话。可在 DSH 左侧会话列表里找到它。',
        en: 'Could not open this session. Find it in the DSH session list on the left.',
      })
      return
    }
    closeRef.current()
  }, [])

  const openBatchConfirm = useCallback(() => {
    const v = viewRef.current
    setBatchScripted(false)
    setBatchConfirm({
      binding: v.reviewBatch,
      items: reconcilableRef.current.map(job => ({ id: job.id, sessionId: job.sessionId ?? v.sessionId, started: startedText(job),
        place: placeOf(job, v, true) ?? '本会话', ...(job.profile ? { profile: job.profile } : {}) })),
    })
  }, [])

  const toggleHistory = useCallback(() => {
    if (foldedSizeRef.current > 0) { setShowAll(true); return }
    setShowAll(false)
    setFocusedJob(undefined)
    setOpenTraces([])
  }, [])

  const onFindTextChange = useCallback((text: string, commit: boolean) => {
    setFindText(text)
    if (commit) setFind(text)
  }, [])

  const onToggleQueue = useCallback((expand: boolean) => {
    queueFocusRef.current = expand ? 'expanded' : 'collapsed'
    setShowQueue(expand)
  }, [])

  const onToggleCleanup = useCallback(() => setCleanupAsk(ask => !ask), [])
  const onCancelCleanup = useCallback(() => setCleanupAsk(false), [])
  const onSubmitCleanup = useCallback(() => { void actions.cleanupWorkers() }, [actions.cleanupWorkers])
  const onAskJobAction = useCallback((id: string, kind: JobAction['kind']) => setConfirming({ kind, id }), [])
  const onKeepJobAction = useCallback(() => setConfirming(null), [])
  const onCancelJob = useCallback((id: string) => { void actions.cancelJob(id) }, [actions.cancelJob])
  const onJobFocusChange = useCallback(
    (id: string, focused: boolean) => setFocusedJob(prev => focused ? id : (prev === id ? undefined : prev)),
    [],
  )
  const onJobTraceChange = useCallback((id: string, open: boolean) => {
    setOpenTraces(ids => {
      const rest = ids.filter(rowId => rowId !== id && shownRef.current.some(row => row.id === rowId))
      return open ? [...rest, id] : rest
    })
  }, [])
  const onCopiedJobId = useCallback((result: CopyResult) => actions.copied('任务编号', result, 'task ID'), [actions.copied])
  const onCopiedConfig = useCallback((result: CopyResult) => actions.copied('T3 配置', result, 'T3 config'), [actions.copied])
  const onDismissIntro = useCallback((openDetails: boolean) => {
    setIntro(false)
    if (openDetails) {
      disclose('details', true)
      requestAnimationFrame(() => (panelRef.current?.querySelector<HTMLElement>('.hb-switch') ?? panelRef.current)?.focus({ preventScroll: true }))
    } else {
      panelRef.current?.focus({ preventScroll: true })
    }
  }, [disclose])
  const onSettingsFallback = useCallback(() => {
    setNotice({
      tone: 'warn',
      text: '请从 DSH 侧栏打开「设置 → 模型」添加订阅账号。',
      en: 'Open Settings → Models from the DSH sidebar to add a subscription account.',
    })
  }, [])
  const onCloseAfterNav = useCallback(() => closeRef.current(false), [])
  const onClose = useCallback(() => closeRef.current(), [])
  const onRefreshClick = useCallback(() => { void actions.refreshStatus(true) }, [actions.refreshStatus])
  const onCloseBatch = useCallback(() => setBatchConfirm(null), [])
  const onBatchScripted = useCallback(() => { setBatchScripted(true); setBatchConfirm(null) }, [])
  const onConfirmBatch = useCallback((targets: readonly BatchReviewTarget[]) => {
    void actions.reconcileBatch(targets)
  }, [actions.reconcileBatch])
  const onChangeParallel = useCallback((next: { enabled: boolean; max: number }) => { void actions.changeParallel(next) }, [actions.changeParallel])
  const onChangeFolders = useCallback((enabled: boolean) => { void actions.changeFolders(enabled) }, [actions.changeFolders])
  const onToggleManage = useCallback(() => setManageOpen(v => !v), [])
  const onCloseManage = useCallback(() => setManageOpen(false), [])
  const onCancelManageConfirm = useCallback(() => setManageConfirm(null), [])

  const showManagePage = canManage && manageOpen && chrome.manageAsPage
  const showName = !remembered && !view.connected && !view.pending && view.alias !== ''
  const connectionTitle = view.connected || remembered
    ? t('当前连接', 'Current connection', locale)
    : reconnecting
      ? t('重新连接', 'Reconnect', locale)
      : t('连接你的工具', 'Connect your tool', locale)
  const reviewPlace = reviewCount === 1 && inWorker(reviewJobs[0]!) ? placeOf(reviewJobs[0]!, view, true) : undefined
  const reviewHint = backgroundCount
    ? t(`后台子任务还在运行${reviewCount > 1 ? ' · ' + backgroundCount + ' 笔' : ''}`, `Background subagent still running${reviewCount > 1 ? ` · ${backgroundCount}` : ''}`, locale)
    : t(`先到对话确认已停，不要重发${reviewPlace ? ' · 在 ' + reviewPlace : ''}`, `Verify stop in conversation, do not resend${reviewPlace ? ` · in ${localize(reviewPlace, 'en')}` : ''}`, locale)
  const reviewShort = chrome.narrowPanel && reviewCount > 1
  const jobsTitle = activeCount > 0 && !load.length
    ? t(`任务 · ${activeCount} 个进行中`, `Tasks · ${activeCount} active`, locale)
    : t('任务', 'Tasks', locale)

  return {
    locale, titleId, batchHintId, manageId,
    refs: {
      panelRef, jobsSectionRef, usageSectionRef, hostDetailsRef, manageToggleRef, manageBackRef,
      footerCloseRef, batchCancelRef, batchTriggerRef, manageCancelRef, revokeBtnRef, disableBtnRef,
      queueToggleRef, cleanupToggleRef, cleanupCancelRef, findButtonRef, findInputRef, findComposingRef,
    },
    chrome,
    live, host, parallel, running, notice, readSeq, cancels, confirming, batchConfirm, unconfirmedView,
    failedCleanupView, batchScripted, manageConfirm, manageOpen, rememberStep, showQueue, waitAnnouncement,
    parallelDraft, parallelError, foldersDraft, foldersError, cleanupAsk, intro, findText, finding,
    disclosed, received, now, locked, remembered, manualActive, manualWithGrant, legacyRevoke, canSend,
    lastRead, readError, stale, refreshing, writing, usageReadFailed, showUsage,
    byTime, shown, queuedJobs, workerShown, matches, queueFolded, listed, preview, folded,
    latestJob, lastSuccess, lastEndpoint, linkedProfiles, unfinished, reviewJobs, reviewCount, needsReview, t3NeedsReview, backgroundCount,
    flashMissing, reconnectWhileBusy, down, unconfigured, parallelActive, foldersActive, canParallelDispatch,
    load, activity, ended, connTrack, liveModel, enableBlock, acceptBlock, modelName, expiredNow,
    reasonInfo, connBadge, stillAllowed, confirmedAt, failedRead, mainGrant, otherRememberedGrant,
    otherMainName, otherReviews, needsCleanup, reconcilableReviews, batchHeld, batchReady, batchResult, cleanable,
    olderCount, showJobs, wrongLiveModel, bodyShowsReason, quietStrip, hostCanJump, showManagePage,
    showName, connectionTitle, reviewPlace, reviewHint, reviewShort, jobsTitle,
    openSession, openSettings, sessionTitle, subagentsOf,
    setRememberStep, setManageConfirm,
    actions: {
      ...actions, disclose, jumpToCurrent, jumpToHost, openMain, openConversationFor, openBatchConfirm,
      toggleHistory, openFind, closeFind, onFindTextChange, onToggleQueue, onToggleCleanup, onCancelCleanup,
      onSubmitCleanup, onAskJobAction, onKeepJobAction, onCancelJob, onJobFocusChange, onJobTraceChange,
      onCopiedJobId, onCopiedConfig, onDismissIntro, onSettingsFallback, onCloseAfterNav, onClose,
      onRefreshClick, onCloseBatch, onBatchScripted, onConfirmBatch, onChangeParallel, onChangeFolders,
      onToggleManage, onCloseManage, onCancelManageConfirm,
    },
  }
}
