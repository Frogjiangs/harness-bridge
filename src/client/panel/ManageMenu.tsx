/**
 * Connection management drawer (footer), full in-panel sub-page on narrow/short viewports,
 * and panel footer actions (`管理连接` + `关闭`).
 */
import { Fragment, memo, useEffect, useRef, type RefObject } from 'react'
import { t, type UiLocale } from '../i18n.ts'
import { disableLabel, disableNames, disableReach, type BridgeView, type CopyResult } from '../panel-jobs.ts'
import type { RememberGrantView } from '../remote.ts'
import type { ManageConfirm, RememberStep } from './PanelPrimitives.tsx'
import { RememberDeviceControl } from './RememberDeviceControl.tsx'

export { RememberDeviceControl }

export type ManageMenuSharedProps = {
  view: BridgeView
  locale: UiLocale
  live: boolean
  remembered: boolean
  manualActive: boolean
  manualWithGrant: boolean
  legacyRevoke: boolean
  locked: boolean
  writing: boolean
  running: string | null
  rememberStep: RememberStep
  manageConfirm: ManageConfirm | null
  waitForRead: boolean
  mainGrant: RememberGrantView | undefined
  manageCancelRef: RefObject<HTMLButtonElement | null>
  revokeBtnRef: RefObject<HTMLButtonElement | null>
  disableBtnRef: RefObject<HTMLButtonElement | null>
  openSession?: (sessionId: string) => boolean
  sessionTitle?: (sessionId: string) => string | undefined
  onRememberStepChange: (step: RememberStep) => void
  onRemember: (allowSend: boolean, verb: string, verbEn: string) => void
  onForget: (clearing?: boolean) => void
  onOpenMain: (sessionId: string) => void
  onCopiedConfig: (result: CopyResult) => void
  onDisconnect: () => void
  onAskManageConfirm: (kind: ManageConfirm) => void
  onCancelManageConfirm: () => void
  onConfirmRevoke: () => void
  onConfirmDisable: () => void
}

export type ManageSubPageProps = ManageMenuSharedProps & {
  manageId: string
  manageBackRef: RefObject<HTMLButtonElement | null>
  onBack: () => void
}

export type PanelFooterProps = ManageMenuSharedProps & {
  manageId: string
  manageOpen: boolean
  showManagePage: boolean
  manageToggleRef: RefObject<HTMLButtonElement | null>
  footerCloseRef: RefObject<HTMLButtonElement | null>
  onToggleManage: () => void
  onClose: () => void
}

function ManageMenuBody({
  view, locale, live, remembered, manualActive, manualWithGrant, legacyRevoke,
  locked, writing, running, rememberStep, manageConfirm, waitForRead, mainGrant,
  manageCancelRef, revokeBtnRef, disableBtnRef, openSession, sessionTitle,
  onRememberStepChange, onRemember, onForget, onOpenMain, onCopiedConfig,
  onDisconnect, onAskManageConfirm, onCancelManageConfirm, onConfirmRevoke, onConfirmDisable,
}: ManageMenuSharedProps) {
  const confirmBoxRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (manageConfirm !== null) confirmBoxRef.current?.scrollIntoView?.({ block: 'nearest' })
  }, [manageConfirm])

  const reach = disableReach(view), { named } = reach
  const disable = disableLabel(view, locale)
  const kept = reach.t3Kept && t('T3 的授权保留，要去掉请用「撤销记住本机」。', 'T3 keeps its saved access. To remove it, use "Revoke remembered device". ', locale)
  const disableOnlyHint = !view.remember?.cleanupPending && !remembered && !view.connected && !named
  const manageHint = disableOnlyHint
    ? null
    : named
    ? view.rememberedProfiles?.length
      ? t('停用桥接会撤销本机所有单独授权的工具，包括其他会话的。只想断开一个工具时，请点它名称旁边的「撤销」。',
        'Disabling the bridge revokes every separately approved tool on this computer, in other sessions too. To revoke just one, click "Revoke" next to its name.', locale)
      : t('停用桥接会撤销本机所有单独授权的工具，包括其他会话的。只想断开一个工具时，请用 forget --profile <名称>。',
        'Disabling the bridge revokes every separately approved tool on this computer, in other sessions too. To revoke just one, use forget --profile <name>.', locale)
    : view.remember?.cleanupPending
    ? t('自动连接已停用。请清除本机的旧授权记录。', 'Auto-connect is disabled. Clear the old authorization record on this device.', locale)
    : remembered && view.remember
    ? manualWithGrant
      ? t(`手动配对和记住本机可以分别关闭。要同时停止两边，请选「${disable}」。`, `Manual pairing and remembered device can be turned off separately. Choose "${disable}" to stop both.`, locale)
      : t(`要停止自动连接，请选「撤销记住本机」。要同时关闭这个会话的桥接，请选「${disable}」。`, `Choose "Revoke remembered device" to stop auto-connect, or "${disable}" to turn off bridging for this session too.`, locale)
    : remembered
    ? t('撤销后，T3 不能再自动连接、发送或取消任务；停用桥接也会撤销本机授权。撤销或停用都不等于任务已完成。', 'After revoking, T3 cannot auto-connect, send, or cancel tasks; disabling the bridge also revokes the device grant. Neither means tasks have finished.', locale)
    : t('断开后，工具需由你本人重新输码配对，重新配对从只读开始；停用桥接会同时拒绝新的配对。断开不等于任务已完成。', 'After disconnecting, your tool must re-pair with a code entered by you (read-only by default); disabling the bridge also blocks new pairings. Disconnecting does not mean tasks have finished.', locale)

  return (
    <Fragment>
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
      {live && view.enabled && view.remember && (
        <RememberDeviceControl
          remember={view.remember}
          connected={view.connected}
          locked={locked}
          running={running}
          step={rememberStep}
          locale={locale}
          onStepChange={onRememberStepChange}
          onRemember={onRemember}
          onForget={onForget}
          onOpenMain={openSession && mainGrant ? () => onOpenMain(mainGrant.sessionId) : undefined}
          waitForRead={waitForRead}
          sessionTitle={sessionTitle}
          onCopied={onCopiedConfig}
        />
      )}
      <div className="hb-actions">
        {(manualActive || (view.connected && !remembered && !view.sessionLinks) || legacyRevoke) && (
          <button ref={revokeBtnRef} type="button" className="hb-btn" disabled={writing}
            onClick={() => {
              if (legacyRevoke) onAskManageConfirm('revoke')
              else onDisconnect()
            }}>
            {running === 'disconnect' || running === 'disconnect-manual'
              ? (legacyRevoke ? t('正在撤销…', 'Revoking…', locale) : t('正在断开…', 'Disconnecting…', locale))
              : legacyRevoke ? t('撤销本机授权', 'Revoke device grant', locale)
              : manualWithGrant ? t('断开手动配对', 'Disconnect manual pairing', locale)
              : t('断开连接', 'Disconnect', locale)}
          </button>
        )}
        <button ref={disableBtnRef} type="button" className="hb-btn hb-btn--danger" disabled={writing}
          onClick={() => onAskManageConfirm('disable')}>
          {running === 'disable' ? t('正在停用…', 'Disabling…', locale) : disable}
        </button>
        {disableOnlyHint && (
          <span className="hb-hint" data-hb="disable-hint">
            {t('停用后，外部工具无法再连接或配对本会话；已提交的任务请以任务状态为准。', 'Once disabled, external tools cannot connect or pair with this session; check task status for submitted tasks.', locale)}
          </span>
        )}
      </div>
      {manageConfirm !== null && (
        <div ref={confirmBoxRef} className="hb-manage-confirm" role="group"
          aria-label={manageConfirm === 'revoke' ? t('确认撤销本机授权', 'Confirm revoke device grant', locale) : t('确认停用桥接', 'Confirm disable bridge', locale)}>
          {manageConfirm === 'disable' && (named || reach.t3) ? <>
            <p className="hb-text">
              {t('停用会关掉本会话的桥接，并撤销下列工具的授权，以后要重新授权才能再连：',
                'This turns off the bridge for this session and revokes access for the tools below. They need your approval again to reconnect:', locale)}
            </p>
            <p className="hb-text" data-hb="disable-names"><strong className="hb-strong">{disableNames(reach, view.sessionId, locale)}</strong></p>
            <p className="hb-text">
              {t('正在跑的任务会被叫停，没发出的不再发出。', 'Running tasks will be asked to stop and queued tasks will not start. ', locale)}
              {kept}
              {t('其他会话的手动配对不受影响。确定停用？', 'Manual pairings in other sessions are not affected. Disable now?', locale)}
            </p>
          </> : <p className="hb-text">
            {manageConfirm === 'revoke'
              ? t('撤销后 T3 不能再自动连上。桥接器会立即请求停止正在跑的任务，没发出的不再发出。确定撤销？', 'After revoking, T3 cannot auto-connect. Running tasks will be asked to stop and queued tasks will not start. Revoke now?', locale)
              : <>
                {t('停用后，外部工具无法再连接本会话。桥接器会立即请求停止桥接正在跑的任务，没发出的不再发出。', 'After disabling, external tools cannot connect to this session. Running bridge tasks will be asked to stop and queued tasks will not start. ', locale)}
                {kept}
                {t('确定停用？', 'Disable now?', locale)}
              </>}
          </p>}
          <div className="hb-actions">
            <button ref={manageCancelRef} type="button" className="hb-btn" disabled={writing}
              onClick={onCancelManageConfirm}>
              {t('取消', 'Cancel', locale)}
            </button>
            {manageConfirm === 'revoke' ? (
              <button type="button" className="hb-btn hb-btn--danger" disabled={writing}
                onClick={onConfirmRevoke}>
                {t('确认撤销', 'Confirm revoke', locale)}
              </button>
            ) : (
              <button type="button" className="hb-btn hb-btn--danger" disabled={writing}
                onClick={onConfirmDisable}>
                {t('确认停用', 'Confirm disable', locale)}
              </button>
            )}
          </div>
        </div>
      )}
    </Fragment>
  )
}

export const ManageSubPage = memo(function ManageSubPage({ manageId, manageBackRef, onBack, ...shared }: ManageSubPageProps) {
  return (
    <div className="hb-manage hb-manage--page" id={manageId} role="group" aria-label={t('管理连接', 'Manage connection', shared.locale)}>
      <div className="hb-manage-page-head">
        <button ref={manageBackRef} type="button" className="hb-btn hb-btn--text" data-hb="manage-back" onClick={onBack}>
          {t('← 返回', '← Back', shared.locale)}
        </button>
        <h3 className="hb-section-title">{t('管理连接', 'Manage connection', shared.locale)}</h3>
      </div>
      <ManageMenuBody {...shared} />
    </div>
  )
})

export const PanelFooter = memo(function PanelFooter({
  manageId, manageOpen, showManagePage, manageToggleRef, footerCloseRef, onToggleManage, onClose, ...shared
}: PanelFooterProps) {
  const canManage = shared.view.enabled || !!shared.view.profileCount
  return (
    <footer className={manageOpen && canManage && !showManagePage ? 'hb-footer hb-footer--open' : 'hb-footer'} data-hb="footer">
      {canManage && !showManagePage && (
        <button ref={manageToggleRef} type="button" className="hb-btn hb-manage-toggle" data-hb="manage-toggle"
          aria-expanded={manageOpen} aria-controls={manageOpen ? manageId : undefined}
          onClick={onToggleManage}>
          {t('管理连接', 'Manage connection', shared.locale)}
        </button>
      )}
      {canManage && manageOpen && !showManagePage && (
        <div className="hb-manage" id={manageId} role="group" aria-label={t('管理连接', 'Manage connection', shared.locale)}>
          <ManageMenuBody {...shared} />
        </div>
      )}
      <button ref={footerCloseRef} type="button" className="hb-btn hb-footer-close" data-hb="footer-close" onClick={onClose}>
        {t('关闭', 'Close', shared.locale)}
      </button>
    </footer>
  )
})
