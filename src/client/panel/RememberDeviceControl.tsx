/**
 * In-panel one-click 「记住这台电脑」 control inside 管理连接 (and cleanup-only banner when disabled).
 */
import { useEffect, useId, useRef, useState } from 'react'
import { localize, t, type UiLocale } from '../i18n.ts'
import {
  formatGrantSession,
  formatRememberedTime,
  rememberGrantKey,
  rememberIneligibleText,
  type CopyResult,
} from '../panel-jobs.ts'
import type { RememberView } from '../remote.ts'
import { CopyButton, focusLost, type RememberStep } from './PanelPrimitives.tsx'

export type RememberDeviceControlProps = {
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
}

export function RememberDeviceControl({
  remember, connected, locked, running, step, locale, onStepChange, onRemember, onForget, onOpenMain, onCopied, sessionTitle, cleanupOnly = false, waitForRead = false,
}: RememberDeviceControlProps) {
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
              {running === 'remember' ? t(`正在${verb}…`, 'Saving…', locale) : t(`确认${verb}`, 'Confirm', locale)}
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
          <pre id={snippetId} className="hb-mono" data-hb-t3-snippet="">{remember.t3ConfigSnippet.trimStart().startsWith('{') ? remember.t3ConfigSnippet : localize(remember.t3ConfigSnippet, locale)}</pre>
          <div className="hb-actions">
            <CopyButton value={remember.t3ConfigSnippet} what="T3 配置" whatEn="T3 config" target={snippetId} locale={locale} onResult={onCopied} />
          </div>
        </div>
      )}
    </div>
  )
}
