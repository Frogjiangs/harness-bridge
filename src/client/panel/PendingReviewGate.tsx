/**
 * Sticky feedback strip and pending-review gate directly below the panel header.
 */
import { memo, type RefObject } from 'react'
import { localize, t, type UiLocale } from '../i18n.ts'
import { describeError } from '../panel-errors.ts'
import { type BatchReview, type BatchReviewTarget, type BridgeJob } from '../panel-jobs.ts'
import { byPerson, renderNotice, type PanelNotice } from './PanelPrimitives.tsx'

export type PendingReviewGateProps = {
  locale: UiLocale
  live: boolean
  locked: boolean
  stale: boolean
  failedRead: boolean
  readError: string | undefined
  refreshing: boolean
  quietStrip: boolean
  needsReview: boolean
  reviewCount: number
  backgroundCount: number
  reviewShort: boolean
  reviewHint: string
  reviewPlace: string | undefined
  firstInView: boolean
  activity: string
  connBadgeDetail: string | undefined
  canOpenBatch: boolean
  firstReviewJob: BridgeJob | undefined
  batchConfirm: BatchReview | null
  batchReady: readonly BatchReviewTarget[]
  batchHeld: readonly BatchReviewTarget[]
  /** Sessions that resume, and sessions that stay paused, once `batchReady` is confirmed. */
  batchResult: { resumes: number; paused: number }
  batchScripted: boolean
  batchHintId: string
  batchTriggerRef: RefObject<HTMLButtonElement | null>
  batchCancelRef: RefObject<HTMLButtonElement | null>
  notice: PanelNotice | null
  waitAnnouncement: string
  onOpenBatch: () => void
  onCloseBatch: () => void
  onConfirmBatch: (targets: readonly BatchReviewTarget[]) => void
  onBatchScripted: () => void
  onInspectJob: (job: BridgeJob) => void
  onJumpToCurrent: () => void
}

export function ReviewList({ items, label, locale }: { items: readonly BatchReviewTarget[]; label: string; locale: UiLocale }) {
  return (
    <ul role="list" aria-label={label}>
      {items.map(({ id, place, started, profile }) => (
        <li key={id}>
          <span className="hb-batch-place">
            {localize(place, locale)}
            {profile && <> · {t(`来自 ${profile}`, `From ${profile}`, locale)}</>}
          </span>{' '}
          <span className="hb-batch-meta">
            {started && <>{localize(started, locale)} · </>}<code className="hb-mono" title={id}>{id.slice(0, 8)}</code>
          </span>
        </li>
      ))}
    </ul>
  )
}

export const PendingReviewGate = memo(function PendingReviewGate({
  locale, live, locked, stale, failedRead, readError, refreshing, quietStrip, needsReview,
  reviewCount, backgroundCount, reviewShort, reviewHint, reviewPlace, firstInView, activity,
  connBadgeDetail, canOpenBatch, firstReviewJob, batchConfirm, batchReady, batchHeld, batchResult: { resumes, paused },
  batchScripted, batchHintId, batchTriggerRef, batchCancelRef, notice, waitAnnouncement,
  onOpenBatch, onCloseBatch, onConfirmBatch, onBatchScripted, onInspectJob, onJumpToCurrent,
}: PendingReviewGateProps) {
  const batchAction = resumes
    ? t(`解除 ${resumes} 个会话的暂停`, `Resume ${resumes} ${resumes === 1 ? 'session' : 'sessions'}`, locale)
    : batchReady.length ? t('核实名单里的任务', 'Confirm listed tasks', locale) : t('等待核实', 'Awaiting review', locale)
  const failedErrorText = failedRead && readError !== undefined
    ? `${t('刷新失败', 'Refresh failed', locale)}${t('：', ': ', locale)}${localize(describeError(readError), locale)}${t('。', '.', locale)}`
    : undefined

  return (
    <div className={needsReview && !failedRead ? 'hb-flash hb-flash--attn' : quietStrip ? 'hb-flash hb-flash--quiet' : 'hb-flash'}>
      <div className="hb-readout" role="group" aria-label={t('刷新反馈', 'Refresh feedback', locale)} tabIndex={stale ? 0 : -1}>
        <p aria-live="assertive" aria-atomic="true" role={failedRead ? 'alert' : undefined}
          title={failedErrorText}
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
                  disabled={!canOpenBatch}
                  onClick={onOpenBatch}>
                  {t('批量核实…', 'Review all…', locale)}
                </button>
              )}
              {reviewCount === 1 && firstReviewJob && (
                <button type="button" className="hb-btn hb-btn--text hb-attn-act" onClick={() => onInspectJob(firstReviewJob)}>
                  {t('去对话查看', 'Inspect chat', locale)}
                </button>
              )}
              {!firstInView && <button type="button" className="hb-jump" onClick={onJumpToCurrent} title={t('定位到待核实的任务', 'Jump to task pending review', locale)}>
                {t('定位任务', 'Jump to task', locale)}</button>}
            </>
            : refreshing
              ? (stale
                ? t('正在重试，仍显示上次确认的状态。', 'Retrying; still showing last confirmed state.', locale)
                : quietStrip ? null : t('正在刷新，保留当前读数。', 'Refreshing; keeping current readings.', locale))
            : <>{activity ? <button type="button" className="hb-jump" onClick={onJumpToCurrent}
                  title={t('定位到进行中的任务', 'Jump to active tasks', locale)}>{activity}<span aria-hidden="true"> ↓</span></button>
                  : connBadgeDetail && localize(connBadgeDetail, locale)}
              </>}
        </p>}
      </div>
      {batchConfirm && (
        <div className="hb-batch-confirm" role="group" aria-label={t('核实会话', 'Review sessions', locale)} aria-describedby={batchHintId}>
          <p className="hb-batch-instruction" id={batchHintId}>
            {t('请确认任务已停止。不会重发。', 'Confirm tasks have stopped. Nothing will auto-resend.', locale)}
            {paused > 0 && t(
              `${paused} 个会话仍会暂停。`,
              ` ${paused} ${paused === 1 ? 'session' : 'sessions'} will stay paused.`,
              locale,
            )}
          </p>
          <div className="hb-batch-list" role="region" aria-label={t('待核实会话名单', 'Sessions pending review', locale)} tabIndex={0}>
            {batchReady.length > 0 && <ReviewList items={batchReady} label={t('本次解除', 'Will resume', locale)} locale={locale} />}
            {batchHeld.length > 0 && <>
              <p className="hb-batch-held">{t('状态有变，这次不放开', 'State changed; keeping paused', locale)}</p>
              <ReviewList items={batchHeld} label={t('这次不放开', 'Keeping paused', locale)} locale={locale} />
            </>}
          </div>
          <div className="hb-actions">
            <button ref={batchCancelRef} type="button" className="hb-btn" disabled={locked} onClick={onCloseBatch}>{t('取消', 'Cancel', locale)}</button>
            <button type="button" className="hb-btn hb-btn--primary" disabled={locked || batchReady.length === 0} onClick={e => {
              if (live && !byPerson(e)) {
                onBatchScripted()
                return
              }
              onConfirmBatch(batchReady)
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
  )
})
