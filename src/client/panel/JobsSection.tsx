/**
 * Task list section: worker cleanup confirmation, local search bar, collapsible queue group,
 * O(N) repeated-reason suppression, and React.memo row isolation.
 */
import { Fragment, memo, useCallback, useEffect, useId, useMemo, useRef, useState, type RefObject } from 'react'
import { TraceView, traceErrorLabel } from '../TraceView.tsx'
import { localize, t, type UiLocale } from '../i18n.ts'
import {
  ACTIVE_STATES,
  JOB_PREVIEW,
  JOB_STATES,
  cancelFeedback,
  inWorker,
  jobMeta,
  jobReason,
  jobWaitLine,
  placeOf,
  repeatedReasonIds,
  reviewBlocked,
  startedText,
  stopConfirmed,
  taskEndpoint,
  type BridgeJob,
  type BridgeView,
  type Cancel,
  type CopyResult,
  type JobAction,
  type JobMeta,
  type SubagentSummary,
} from '../panel-jobs.ts'
import { clock } from '../panel-meters.ts'
import type { ParallelView } from '../remote.ts'
import { JobTool } from './JobTool.tsx'
import { Chip, CopyButton, Section, byPerson, focusLost, isImeKey, rowFallbackButton } from './PanelPrimitives.tsx'

export type JobRowProps = {
  job: BridgeJob
  hidden: boolean
  /** The same reason was already said by a row above (several tasks stuck the same way). */
  repeated?: boolean
  /** Which session the task runs in, once several can; `canOpen` shows a work session in DSH. */
  place?: string
  subagentTotal?: number
  waitLine: string
  canOpen: boolean
  canInspect: boolean
  compactReview?: boolean
  cancel: Cancel | undefined
  confirming?: JobAction['kind']
  locked: boolean
  reviewBlocked: boolean
  strict: boolean
  locale: UiLocale
  onOpenWorker: (sessionId: string) => void
  onInspectConversation: (job: BridgeJob) => void
  onAsk: (id: string, kind: JobAction['kind']) => void
  onKeep: () => void
  onCancel: (id: string) => void
  onReconcile: (id: string) => void
  onCopied: (result: CopyResult) => void
  onFocusChange: (id: string, focused: boolean) => void
  onTraceChange: (id: string, expanded: boolean) => void
}

export const JobRow = memo(function JobRow({
  job, hidden, repeated, place, subagentTotal = 0, waitLine, canOpen, canInspect, compactReview, cancel,
  confirming, locked, reviewBlocked: isReviewBlocked, strict, locale,
  onOpenWorker, onInspectConversation, onAsk, onKeep, onCancel, onReconcile, onCopied,
  onFocusChange, onTraceChange,
}: JobRowProps) {
  const idRef = useId()
  const reviewRef = useId()
  const rowRef = useRef<HTMLLIElement>(null)
  const safeCancelRef = useRef<HTMLButtonElement>(null)
  const safeReconcileRef = useRef<HTMLButtonElement>(null)
  const askCancelRef = useRef<HTMLButtonElement>(null)
  const askReconcileRef = useRef<HTMLButtonElement>(null)
  const shownConfirm = useRef(confirming)
  const [scripted, setScripted] = useState(false)
  // Keep an inspected timeline mounted when the queue folds on close, so its
  // toggle commits aria-expanded=false. Untouched hidden rows stay lazy.
  const [inspected, setInspected] = useState(false)
  const meta: JobMeta = jobMeta(job) ?? { label: `未知状态（${job.state}）`, tone: 'warn' }
  const feedback = stopConfirmed(job) ? null : cancelFeedback(job.state, cancel)
  const error = jobReason(job, traceErrorLabel)
  const explain = (error !== '' || (job.state === 'uncertain' && job.needsReview !== true)) && !repeated
  const started = job.state === 'uncertain' ? startedText(job) : ''
  const endpoint = taskEndpoint(job)
  const placeDisplay = place !== undefined ? localize(place, locale) : undefined
  const handleTraceChange = useCallback((open: boolean) => {
    if (open) setInspected(true)
    onTraceChange(job.id, open)
  }, [onTraceChange, job.id])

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
      onFocus={() => onFocusChange(job.id, true)}
      onBlur={e => {
        if (e.currentTarget.contains(e.relatedTarget as Node | null)) return
        onFocusChange(job.id, false)
      }}>
      <div className="hb-job-head">
        <Chip tone={meta.tone}>{localize(meta.label, locale)}</Chip>
        <span className="hb-job-id hb-mono" id={idRef} title={job.id}>
          {job.id.length > 12 ? <>{job.id.slice(0, 8)}<span className="hb-job-id-rest">{job.id.slice(8)}</span></> : job.id}
        </span>
        <CopyButton value={job.id} what="任务编号" whatEn="task ID" target={idRef} locale={locale} onResult={onCopied} />
        {job.profile !== undefined ? <JobTool profile={job.profile} place={placeDisplay} locale={locale} /> : placeDisplay !== undefined && (
          <span className="hb-job-place">
            <span className="hb-job-place-name" title={placeDisplay}><span className="hb-sr-only">{t('会话：', 'Session: ', locale)}</span>{placeDisplay}</span>
            {canOpen && job.sessionId && (
              <button type="button" className="hb-btn hb-btn--text hb-job-open" aria-label={t(`打开会话 ${placeDisplay}`, `Open session ${placeDisplay}`, locale)}
                aria-describedby={idRef} title={t('在 DSH 里打开这个会话', 'Open this session in DSH', locale)}
                onClick={() => onOpenWorker(job.sessionId!)}>{t('打开', 'Open', locale)}</button>
            )}
          </span>
        )}
        {subagentTotal > 0 && (
          <span className="hb-job-subagents" data-hb="job-subagents">
            {t(`子智能体 ${subagentTotal}`, `${subagentTotal} ${subagentTotal === 1 ? 'subagent' : 'subagents'}`, locale)}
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
        {(!hidden || inspected) && job.trace && <TraceView trace={job.trace} endpoint={endpoint || undefined} hideWait={waitLine.includes('已等 ') || /\bwaited\b/i.test(waitLine)} stopConfirmed={stopConfirmed(job)} locale={locale} refreshShortcut hidden={hidden} onExpandedChange={handleTraceChange} />}
        {meta.cancellable && confirming !== 'cancel' && (
          <button ref={askCancelRef} type="button" className="hb-btn hb-btn--text hb-job-act" disabled={locked} aria-describedby={idRef}
            aria-label={cancel === undefined ? t('取消任务', 'Cancel task', locale) : undefined} onClick={() => onAsk(job.id, 'cancel')}>
            {cancel === 'sending' ? t('正在发送取消…', 'Cancelling…', locale) : cancel === undefined ? t('取消', 'Cancel', locale) : t('重新发送取消', 'Retry cancel', locale)}
          </button>
        )}
        {job.state === 'uncertain' && (canInspect || (job.needsReview === true && confirming !== 'reconcile')) && (
          <span className="hb-job-acts">
            {canInspect && (
              <button type="button" className="hb-btn hb-btn--text hb-job-act" disabled={locked} onClick={() => onInspectConversation(job)}>
                {t('去对话查看', 'Inspect chat', locale)}
              </button>
            )}
            {job.needsReview === true && confirming !== 'reconcile' && (
              <button ref={askReconcileRef} type="button" className="hb-btn hb-job-act" disabled={locked || isReviewBlocked} aria-describedby={idRef}
                title={t('只解除会话暂停，不会重新发送原任务', 'Only resumes the session; will not resend the original task', locale)} onClick={() => onAsk(job.id, 'reconcile')}>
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
          <button type="button" className="hb-btn hb-btn--danger" disabled={locked} onClick={() => onCancel(job.id)}>{t('确认取消', 'Confirm cancel', locale)}</button>
        </div>
      )}
      {job.state === 'uncertain' && job.needsReview === true && (isReviewBlocked || confirming === 'reconcile' || scripted) && (
        <div className="hb-field">
          {isReviewBlocked && <p className="hb-hint">{job.backgroundActive === true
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
                <button type="button" className="hb-btn hb-btn--primary" disabled={locked || isReviewBlocked}
                  aria-describedby={reviewRef}
                  onClick={e => {
                    // Only the person who checked DSH lifts the pause; a scripted click never does.
                    if (strict && !byPerson(e)) {
                      setScripted(true)
                      onKeep()
                      return
                    }
                    setScripted(false)
                    onReconcile(job.id)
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
})

export type JobsSectionProps = {
  view: BridgeView
  locale: UiLocale
  live: boolean
  remembered: boolean
  canSend: boolean
  locked: boolean
  writing: boolean
  jobsTitle: string
  sectionRef: RefObject<HTMLElement | null>
  shown: readonly BridgeJob[]
  queuedJobs: readonly BridgeJob[]
  workerShown: boolean
  matches: ReadonlySet<string> | null
  queueFolded: ReadonlySet<string>
  listed: readonly BridgeJob[]
  preview: number
  folded: ReadonlySet<string>
  olderCount: number
  unfinished: boolean
  reviewCount: number
  failedRead: boolean
  parallel: ParallelView | undefined
  cleanable: number
  cleanupAsk: boolean
  cleanupToggleRef: RefObject<HTMLButtonElement | null>
  cleanupCancelRef: RefObject<HTMLButtonElement | null>
  finding: boolean
  findText: string
  findButtonRef: RefObject<HTMLButtonElement | null>
  findInputRef: RefObject<HTMLInputElement | null>
  findComposingRef: RefObject<boolean>
  showQueue: boolean
  queueToggleRef: RefObject<HTMLButtonElement | null>
  cancels: ReadonlyMap<string, Cancel>
  confirming: JobAction | null
  openSession?: (sessionId: string) => boolean
  subagentsOf?: (sessionId: string) => SubagentSummary | undefined
  onToggleCleanup: () => void
  onCancelCleanup: () => void
  onSubmitCleanup: () => void
  onOpenFind: () => void
  onCloseFind: () => void
  onFindTextChange: (text: string, commit: boolean) => void
  onToggleQueue: (expand: boolean) => void
  onToggleHistory: () => void
  onOpenWorker: (sessionId: string) => void
  onInspectConversation: (job: BridgeJob) => void
  onAskJobAction: (id: string, kind: JobAction['kind']) => void
  onKeepJobAction: () => void
  onCancelJob: (id: string) => void
  onReconcileJob: (id: string) => void
  onJobFocusChange: (id: string, focused: boolean) => void
  onJobTraceChange: (id: string, open: boolean) => void
  onCopiedJobId: (result: CopyResult) => void
}

export const JobsSection = memo(function JobsSection({
  view, locale, live, remembered, canSend, locked, writing, jobsTitle, sectionRef,
  shown, queuedJobs, workerShown, matches, queueFolded, listed, preview, folded,
  olderCount, unfinished, reviewCount, failedRead, parallel,
  cleanable, cleanupAsk, cleanupToggleRef, cleanupCancelRef,
  finding, findText, findButtonRef, findInputRef, findComposingRef,
  showQueue, queueToggleRef, cancels, confirming, openSession, subagentsOf,
  onToggleCleanup, onCancelCleanup, onSubmitCleanup, onOpenFind, onCloseFind, onFindTextChange,
  onToggleQueue, onToggleHistory, onOpenWorker, onInspectConversation,
  onAskJobAction, onKeepJobAction, onCancelJob, onReconcileJob,
  onJobFocusChange, onJobTraceChange, onCopiedJobId,
}: JobsSectionProps) {
  const repeatedIds = useMemo(
    () => repeatedReasonIds(shown, id => folded.has(id) || queueFolded.has(id)),
    [shown, folded, queueFolded],
  )
  const workerTitles = useMemo(() => {
    const map = new Map<string, string>()
    if (Array.isArray(view.workers)) {
      for (const w of view.workers) {
        const title = w.title.trim()
        if (title !== '') map.set(w.sessionId, title)
      }
    }
    return map
  }, [view.workers])

  return (
    <Section title={jobsTitle} className="hb-jobs-section" sectionRef={sectionRef} aside={
      (cleanable > 0 || shown.length > JOB_PREVIEW || finding) && <span className="hb-job-tools">
        {cleanable > 0 && !finding && (
          <button ref={cleanupToggleRef} type="button" className="hb-btn hb-btn--quiet hb-cleanup-btn" data-hb="cleanup-toggle" aria-expanded={cleanupAsk}
            disabled={locked} onClick={onToggleCleanup}>{t('清理已完成的会话', 'Archive completed', locale)}</button>
        )}
        {(shown.length > JOB_PREVIEW || finding) && (
          <button type="button" className="hb-btn hb-btn--quiet hb-find-btn" data-hb="find-toggle" ref={findButtonRef}
            aria-expanded={finding} aria-keyshortcuts={finding ? 'Control+F Escape' : 'Control+F'}
            title={finding ? t('结束查找（Esc）', 'Close find (Esc)', locale) : t(`在最近 ${shown.length} 条里查找（Ctrl+F）`, `Search recent ${shown.length} tasks (Ctrl+F)`, locale)}
            onClick={() => finding ? onCloseFind() : onOpenFind()}>{finding ? t('结束查找', 'Done', locale) : t('查找任务', 'Find', locale)}</button>
        )}
      </span>
    }>
      {cleanupAsk && cleanable > 0 && (
        <div className="hb-cleanup" data-hb="cleanup-confirm" role="group" aria-label={t('清理已完成的 T3 会话', 'Archive completed T3 work sessions', locale)}>
          <p className="hb-hint">
            {t(`把 ${cleanable} 个已完成的 T3 会话归档收起，不会删除。要找回：DSH 左侧「工作区」标题右边的「视图选项」→「仅显示已归档」。`, `Archive ${cleanable} completed T3 work ${cleanable === 1 ? 'session' : 'sessions'} (nothing is deleted). To view them again: Workspaces → View options → Archived only.`, locale)}
          </p>
          <div className="hb-actions">
            <button ref={cleanupCancelRef} type="button" className="hb-btn hb-btn--quiet" data-hb="cleanup-cancel" onClick={onCancelCleanup}>{t('取消', 'Cancel', locale)}</button>
            <button type="button" className="hb-btn" data-hb="cleanup-submit" disabled={locked} onClick={onSubmitCleanup}>{t(`归档 ${cleanable} 个`, `Archive ${cleanable}`, locale)}</button>
          </div>
        </div>
      )}
      {finding && (
        <div className="hb-find">
          <input ref={findInputRef} type="text" className="hb-input" data-hb="find-input" value={findText} autoComplete="off" spellCheck={false} maxLength={96}
            placeholder={t('任务号、会话名、端点或状态', 'Task ID, session name, endpoint, or status', locale)} aria-label={t('按任务号、会话名、端点或状态查找', 'Search by task ID, session name, endpoint, or status', locale)}
            onCompositionStart={() => { findComposingRef.current = true }}
            onCompositionEnd={e => { findComposingRef.current = false; onFindTextChange(e.currentTarget.value, true) }}
            onChange={e => onFindTextChange(e.currentTarget.value, !findComposingRef.current)}
            onKeyDown={e => {
              if (findComposingRef.current || isImeKey(e)) { e.stopPropagation(); return }
              if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation() }
            }} />
          <span className="hb-hint" role="status">
            {matches && (matches.size
              ? t(`匹配 ${matches.size} 条`, `${matches.size} ${matches.size === 1 ? 'match' : 'matches'}`, locale)
              : t(`最近 ${shown.length} 条里没有。更早的任务请到发出任务的工具里，用任务号查。`, `No matches in recent ${shown.length} tasks. Check older tasks by task ID in the tool that sent them.`, locale))}
            {matches && shown.length - folded.size > matches.size && t(' · 进行中和待处理的任务仍显示', ' · Active and pending-review tasks stay visible', locale)}
          </span>
        </div>
      )}
      {unfinished && (
        <p className="hb-banner hb-tone--warn">
          {remembered
            ? t('现在没有 T3 连着，仍有任务在跑。用原任务号查，不要换号重发。', 'No T3 client connected right now, while tasks are still running. Check by original task ID; do not resend under a new ID.', locale)
            : t('手动配对已断开，仍有任务在跑。断开不等于完成，以任务状态为准。', 'Manual pairing disconnected. Tasks are still running. Disconnecting does not mean completion—follow task status.', locale)}
        </p>
      )}
      {shown.length === 0 ? (
        <p className="hb-empty">
          {t('还没有任务。', 'No tasks yet. ', locale)}
          {view.connected && !canSend
            ? t('当前连接只能查看，这个工具不能发单。', 'This connection is read-only; this tool cannot send tasks.', locale)
            : t('外部工具发单后会出现在这里。', 'Tasks sent by your tool will appear here.', locale)}
        </p>
      ) : (
        <ul className="hb-jobs">
          {shown.map(job => {
            const isHidden = folded.has(job.id) || queueFolded.has(job.id)
            // Pass the two displayed values separately so a fresh summary object
            // does not redraw a row, but a change in elapsed seconds still does.
            const visibleActive = !isHidden && ACTIVE_STATES.has(job.state)
            return (<Fragment key={job.id}>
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
                    onClick={() => onToggleQueue(true)}>{t('展开', 'Expand', locale)}</button>
                </li>
              )}
              <JobRow
                job={job}
                hidden={isHidden}
                cancel={cancels.get(job.id)}
                strict={live}
                repeated={repeatedIds.has(job.id)}
                place={placeOf(job, view, workerShown, workerTitles)}
                subagentTotal={visibleActive ? subagentsOf?.(job.sessionId ?? view.sessionId)?.total : undefined}
                waitLine={visibleActive ? jobWaitLine(job) : ''}
                canOpen={Boolean(openSession && inWorker(job))}
                canInspect={job.state === 'uncertain' && !(reviewCount === 1 && job.needsReview === true && !failedRead)}
                compactReview={reviewCount > 1}
                confirming={confirming?.id === job.id ? confirming.kind : undefined}
                locked={JOB_STATES.get(job.state)?.cancellable ? writing : locked}
                reviewBlocked={reviewBlocked(view, job)}
                locale={locale}
                onOpenWorker={onOpenWorker}
                onInspectConversation={onInspectConversation}
                onAsk={onAskJobAction}
                onKeep={onKeepJobAction}
                onCancel={onCancelJob}
                onReconcile={onReconcileJob}
                onCopied={onCopiedJobId}
                onFocusChange={onJobFocusChange}
                onTraceChange={onJobTraceChange}
              />
              {showQueue && queuedJobs.length > 1 && job.id === queuedJobs[queuedJobs.length - 1]?.id && (
                <li className="hb-queue hb-queue--open">
                  <span className="hb-queue-text hb-dim">{t(`以上 ${queuedJobs.length} 笔在排队`, `${queuedJobs.length} queued above`, locale)}</span>
                  <button ref={queueToggleRef} type="button" className="hb-btn hb-btn--text hb-queue-toggle" aria-expanded={true}
                    aria-label={t('收起排队任务', 'Collapse queued tasks', locale)}
                    onClick={() => onToggleQueue(false)}>{t('收起', 'Collapse', locale)}</button>
                </li>
              )}
            </Fragment>)
          })}
        </ul>
      )}
      {!matches && listed.length > preview && (
        <button type="button" className="hb-btn hb-btn--quiet hb-more" aria-expanded={folded.size === 0}
          onClick={onToggleHistory}>
          {folded.size === 0
            ? t('收起较早的任务', 'Hide older tasks', locale)
            : t(`显示较早的 ${folded.size} 个`, `Show ${folded.size} older`, locale)}
        </button>
      )}
      {olderCount > 0 && (
        <p className="hb-hint">
          {t(`另有 ${olderCount} 个更早的任务没显示，请到发出任务的工具里，用任务号查。`, `${olderCount} older ${olderCount === 1 ? 'task is' : 'tasks are'} not shown; look them up by task ID in the tool that sent them.`, locale)}
        </p>
      )}
    </Section>
  )
})
