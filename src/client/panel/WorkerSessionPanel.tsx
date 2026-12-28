/**
 * Panel view shown when the currently open DSH conversation is a T3 worker session (`!view.enabled && view.workerOf`).
 */
import { useEffect, useId, useRef, useState, useSyncExternalStore, type KeyboardEvent } from 'react'
import { getUiLocale, localize, subscribeUiLocale, t } from '../i18n.ts'
import { UNCONFIRMED, describeError } from '../panel-errors.ts'
import { humanSessionName, reviewLifted } from '../panel-jobs.ts'
import type { Tone } from '../panel-meters.ts'
import type { WorkerOriginView } from '../remote.ts'
import { PanelHeader } from './PanelHeader.tsx'
import {
  Chip,
  byPerson,
  focusLost,
  isImeKey,
  renderNotice,
  type BridgePanelProps,
  type PanelNotice,
} from './PanelPrimitives.tsx'

export type WorkerSessionPanelProps = BridgePanelProps & { workerOf: WorkerOriginView }

export function WorkerSessionPanel({ view, workerOf, send, close, refreshError, openSession, sessionTitle }: WorkerSessionPanelProps) {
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
    ? { label: t('等你处理 · 1 笔待核实', 'Action needed · 1 pending review', locale), tone: 'warn' }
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
      <PanelHeader titleId={titleId} close={close} locale={locale} status={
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
