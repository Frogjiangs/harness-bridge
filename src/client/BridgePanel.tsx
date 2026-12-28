/**
 * Harness Bridge panel for DSH 0.3.0-rc.2 / 0.4.0: pure presentational facade.
 *
 * Keeps 100% of original public exports and composes the modular UI sub-components under
 * `src/client/panel/` with zero `@deepseek-ai/*` runtime dependencies and zero CSS imports.
 */
import { useId, useMemo, useSyncExternalStore, type ReactNode } from 'react'
import { getUiLocale, localize, subscribeUiLocale, t } from './i18n.ts'
import { DEVICE_CLEANUP, WAITING_FOR_LINES } from './panel-errors.ts'
import { routeSimulated } from './panel-meters.ts'
import { ClientConnectCard } from './panel/ClientConnectCard.tsx'
import { JobsSection } from './panel/JobsSection.tsx'
import { ManageSubPage, PanelFooter, RememberDeviceControl } from './panel/ManageMenu.tsx'
import { MeterSection } from './panel/MeterSection.tsx'
import { DisconnectGuidance, EnableForm, ManualPairing, PairingSection } from './panel/PairingSection.tsx'
import { PanelHeader, RefreshButton, SessionHeaderStatus } from './panel/PanelHeader.tsx'
import { isSafeConnectorCliPath, type BridgePanelProps } from './panel/PanelPrimitives.tsx'
import { PendingReviewGate } from './panel/PendingReviewGate.tsx'
import { SettingsSection } from './panel/SettingsSection.tsx'
import { ToolsSection, offersTools } from './panel/ToolsSection.tsx'
import { WorkerSessionPanel } from './panel/WorkerSessionPanel.tsx'
import { useInstalledClients } from './panel/useInstalledClients.ts'
import { useSessionPanel } from './panel/useSessionPanel.ts'
import { sessionProfiles } from './panel-jobs.ts'

export { UNCONFIRMED, describeError, notSaved } from './panel-errors.ts'
export { pickedText, waitReasonText, waitText } from './panel-meters.ts'
export {
  PARALLEL_LIMIT, bridgeStatusSummary, parallelChoices, parallelLabel, parallelNow, parallelUpTo, taskLoad,
  type BridgeJob, type BridgeView, type HostCapability, type HostDiagnostics, type JobTrace, type PanelAction,
  type SubagentSummary, type TraceStep,
} from './panel-jobs.ts'
export { ReadDiscardedError } from './panel/useSessionPanel.ts'
export type { BridgePanelProps } from './panel/PanelPrimitives.tsx'

export function BridgePanel(props: BridgePanelProps) {
  const { view, send, close, refreshError, openSession, sessionTitle } = props
  // All local state (drafts, typed codes, feedback, in-flight flags) belongs to one
  // session: another session id remounts the panel, so nothing carries over.
  if (!view.sessionId) return <EmptyPanel close={close} />
  if (!view.enabled && view.workerOf) {
    return (
      <WorkerSessionPanel key={view.sessionId} view={view} workerOf={view.workerOf}
        send={send} close={close} refreshError={refreshError} openSession={openSession} sessionTitle={sessionTitle} />
    )
  }
  return <SessionPanel key={view.sessionId} {...props} />
}

function EmptyPanel({ close }: { close: () => void }) {
  const locale = useSyncExternalStore(subscribeUiLocale, getUiLocale, getUiLocale)
  const titleId = useId()
  return (
    <section className="hb-panel" data-hb="panel" lang={locale === 'en' ? 'en' : 'zh-CN'} aria-labelledby={titleId}>
      <PanelHeader titleId={titleId} close={close} locale={locale} />
      <div className="hb-body" data-hb="body">
        <p className="hb-empty">{t('没有当前会话。打开一个 DSH 会话后再使用桥接。', 'No active session. Open a DSH conversation to use the bridge.', locale)}</p>
      </div>
    </section>
  )
}

function SessionPanel(props: BridgePanelProps) {
  const { view, close } = props
  const s = useSessionPanel(props)
  const { locale, refs, chrome, actions } = s
  // Those with a row of their own in the list say there whether they are connected.
  const idleClients = (view.profileCount ?? 0) - sessionProfiles(view).length
  const { installed, onCardToggle, onClientConfig } = useInstalledClients(view.canScanClients ? props.scanClients : undefined, actions.runClientConfig,
    (view.rememberedProfiles?.length ?? 0) > 0)

  const guidance: ReactNode = useMemo(() => (s.remembered || view.remember?.cleanupPending ? null : view.connected ? (
    s.expiredNow ? (
      <p className="hb-banner hb-tone--err">
        <strong className="hb-strong">{t('授权已失效', 'Grant expired', locale)}</strong>
        {t('：等工具断开，或在底部「管理连接」先断开，再重新配对并用原任务号查状态。', ': wait for the tool to disconnect, or disconnect under "Manage connection" below, then re-pair and check status using the original task ID.', locale)}
      </p>
    ) : !s.canSend ? (
      <p className="hb-text">
        {t('当前仅可查看状态（只读）。如需发送或取消任务，请在底部「管理连接」中先「断开连接」后重新配对并勾选发送权限；重新配对从只读开始。', 'Currently read-only. To send or cancel tasks, open "Manage connection" below, disconnect, re-pair, and check send permission. New pairings start read-only.', locale)}
      </p>
    ) : (
      <p className="hb-hint">{t('如需改回只读或更改权限，请在底部「管理连接」中断开后重新配对；重新配对从只读开始。', 'To switch back to read-only or change permissions, disconnect under "Manage connection" below and re-pair (starts read-only).', locale)}</p>
    )
  ) : !view.pending && !view.alias && view.remember ? (
    <p className="hb-text">
      {(s.needsReview && s.failedRead) || (!s.needsReview && s.unfinished) ? t('请先核对已有任务，避免重发。', 'Verify existing tasks first to avoid resending. ', locale) : ''}
      {view.remember.eligible && view.remember.hasCompletedJob && view.remember.canReRemember
        ? view.remember.grant && !view.remember.grant.isCurrentSession
          ? t('本机已记住另一个会话。要把自动连接移回这里，请在「管理连接」里选「换到当前会话」。', 'Another session is remembered on this device. To move auto-connect here, choose "Switch to this session" in "Manage connection". ', locale)
          : t('要重新记住这台电脑，请在「管理连接」里选「记住这台电脑」。', 'To remember this device again, choose "Remember this device" in "Manage connection". ', locale)
        : t('当前没有手动配对的连接名。', 'No manual pairing connection name is active. ', locale)}
      {t('要手动配对，请在「管理连接」里停用桥接，再重新启用。', 'To pair manually, disable the bridge in "Manage connection" and enable it again.', locale)}
    </p>
  ) : !view.pending ? (
    <DisconnectGuidance live={s.live} cause={s.connTrack.cause} unfinished={s.unfinished}
      needsReview={s.t3NeedsReview} latestJob={s.latestJob} hasLinkedProfile={s.linkedProfiles} now={s.now} locale={locale}
      endedAt={s.ended !== undefined && s.ended.reason === s.connTrack.cause ? s.ended.endedAt : undefined} />
  ) : null), [
    s.remembered, view.remember, view.connected, view.pending, view.alias,
    s.expiredNow, s.canSend, s.needsReview, s.t3NeedsReview, s.failedRead, s.unfinished, s.linkedProfiles,
    s.live, s.connTrack.cause, s.latestJob, s.now, s.ended, locale,
  ])

  // Expiry while still linked is the one connected state that needs action in the body.
  const bodyGuidance = view.connected && !s.remembered && !s.expiredNow ? null : guidance
  const connectedHint = view.connected && !s.remembered && !s.expiredNow ? guidance : null

  const manageShared = {
    view,
    locale,
    live: s.live,
    remembered: s.remembered,
    manualActive: s.manualActive,
    manualWithGrant: s.manualWithGrant,
    legacyRevoke: s.legacyRevoke,
    locked: s.locked,
    writing: s.writing,
    running: s.running,
    rememberStep: s.rememberStep,
    manageConfirm: s.manageConfirm,
    waitForRead: view === s.failedCleanupView,
    mainGrant: s.mainGrant,
    manageCancelRef: refs.manageCancelRef,
    revokeBtnRef: refs.revokeBtnRef,
    disableBtnRef: refs.disableBtnRef,
    openSession: s.openSession,
    sessionTitle: s.sessionTitle,
    onRememberStepChange: s.setRememberStep,
    onRemember: actions.rememberDevice,
    onForget: actions.forget,
    onOpenMain: actions.openMain,
    onCopiedConfig: actions.onCopiedConfig,
    onDisconnect: actions.disconnect,
    onAskManageConfirm: s.setManageConfirm,
    onCancelManageConfirm: actions.onCancelManageConfirm,
    onConfirmRevoke: actions.confirmRevoke,
    onConfirmDisable: actions.confirmDisable,
  }

  const toolsHere = offersTools(view)
  const enabling = s.running === 'enable'
  // Without quota the reason is with the meters, which come after both forms.
  const reasonAbove = s.bodyShowsReason && !(s.down?.kind === 'exhausted' && s.showUsage)
  const enableForm = useMemo(() => !s.unconfigured && (
    <EnableForm live={s.live} ready={s.liveModel} flashMissing={s.flashMissing} block={s.enableBlock} showBlock={!reasonAbove} locked={s.locked}
      running={enabling} locale={locale} onEnable={actions.enableBridge} />
  ), [s.unconfigured, s.live, s.liveModel, s.flashMissing, s.enableBlock, reasonAbove, s.locked, enabling, locale, actions.enableBridge])
  const connectCard = (toolsHere || view.connectorTooOld || isSafeConnectorCliPath(props.connectorCliPath)) && (
    <ClientConnectCard locale={locale} view={view} tooOld={view.connectorTooOld} connectorCliPath={props.connectorCliPath} connectorNodePath={props.connectorNodePath}
      canWriteConfig={view.canWriteConfig === true} locked={s.locked} onClientConfig={onClientConfig}
      installed={installed} onToggle={onCardToggle} />
  )
  // Its settings are for tools that pair by code, so it stays with that way in while the tools' own form is the first one.
  const manualBelow = toolsHere && !view.enabled

  return (
    <section ref={refs.panelRef} className="hb-panel" data-hb="panel" data-hb-narrow={chrome.narrowPanel ? 'true' : undefined}
      tabIndex={-1} lang={locale === 'en' ? 'en' : 'zh-CN'} aria-labelledby={s.titleId} aria-busy={s.locked}
      onFocus={chrome.onPanelFocus} onBlur={chrome.onPanelBlur} onKeyDown={chrome.onPanelKeyDown}>
      <PanelHeader titleId={s.titleId} close={close} locale={locale} status={
        <SessionHeaderStatus
          locale={locale} stale={s.stale} badge={s.connBadge} load={s.load}
          receivedAt={s.received.at} confirmedAt={s.confirmedAt} narrowPanel={chrome.narrowPanel}
          usageReadFailed={s.usageReadFailed} refreshing={s.refreshing} hasLastRead={s.lastRead !== null}
        />
      }>
        <RefreshButton locale={locale} locked={s.locked} refreshing={s.refreshing} onRefresh={actions.onRefreshClick} />
      </PanelHeader>

      <PendingReviewGate
        locale={locale} live={s.live} locked={s.locked} stale={s.stale} failedRead={s.failedRead}
        readError={s.readError} refreshing={s.refreshing} quietStrip={s.quietStrip}
        needsReview={s.needsReview} reviewCount={s.reviewCount} backgroundCount={s.backgroundCount}
        reviewShort={s.reviewShort} reviewHint={s.reviewHint} reviewPlace={s.reviewPlace}
        firstInView={chrome.firstInView} activity={s.activity} connBadgeDetail={s.connBadge.detail}
        canOpenBatch={view.enabled && !s.locked && !s.unconfirmedView && s.batchConfirm === null && s.reconcilableReviews.length > 0}
        firstReviewJob={s.reviewJobs[0]} batchConfirm={s.batchConfirm} batchReady={s.batchReady} batchHeld={s.batchHeld}
        batchResult={s.batchResult}
        batchScripted={s.batchScripted} batchHintId={s.batchHintId} batchTriggerRef={refs.batchTriggerRef}
        batchCancelRef={refs.batchCancelRef} notice={s.notice} waitAnnouncement={s.waitAnnouncement}
        onOpenBatch={actions.openBatchConfirm} onCloseBatch={actions.onCloseBatch} onConfirmBatch={actions.onConfirmBatch}
        onBatchScripted={actions.onBatchScripted} onInspectJob={actions.openConversationFor} onJumpToCurrent={actions.jumpToCurrent}
      />

      {s.showManagePage && (
        <ManageSubPage {...manageShared} manageId={s.manageId} manageBackRef={refs.manageBackRef} onBack={actions.onCloseManage} />
      )}

      {/* Hide the main body instead of unmounting it on narrow sub-pages so find text and expanded traces survive round-trips. */}
      <div className="hb-body" data-hb="body" hidden={s.showManagePage} style={s.showManagePage ? { display: 'none' } : undefined}>
        <>
          {idleClients > 0 && <p className="hb-hint">
            {t(`另有 ${idleClients} 个客户端可连接本会话。`,
              idleClients === 1 ? 'One other client can connect to this session.' : `${idleClients} other clients can connect to this session.`, locale)}
          </p>}
          {s.needsCleanup && view.remember && (!view.enabled || !s.manageOpen) && (
            <div className="hb-section">
              <p className="hb-hint">
                {view.remember.cleanupPending
                  ? localize(DEVICE_CLEANUP, locale) + t('。', '.', locale)
                  : t('本机有一份尚未连接的记录。请先核对授权。', 'An unconnected device record exists on this machine. Review the authorization first.', locale)}
              </p>
              <RememberDeviceControl remember={view.remember} connected={false} locked={s.locked}
                running={s.running} step={s.rememberStep} locale={locale} onStepChange={s.setRememberStep}
                onForget={actions.forget} onCopied={actions.onCopiedConfig}
                waitForRead={view === s.failedCleanupView} sessionTitle={s.sessionTitle} cleanupOnly />
            </div>
          )}
        </>
        <PairingSection
          view={view} locale={locale} live={s.live} locked={s.locked} toolsBelow={toolsHere} enableForm={enableForm}
          running={s.running} readSeq={s.readSeq} otherRememberedGrant={s.otherRememberedGrant}
          otherMainName={s.otherMainName} otherReviews={s.otherReviews} intro={s.intro} hasParallel={s.parallel !== undefined}
          flashMissing={s.flashMissing} wrongLiveModel={s.wrongLiveModel} unconfigured={s.unconfigured}
          reconnectWhileBusy={s.reconnectWhileBusy}
          canParallelDispatch={s.canParallelDispatch} down={s.down} showUsage={s.showUsage}
          reasonInfo={s.reasonInfo} stillAllowed={s.stillAllowed} hostCanJump={s.hostCanJump}
          acceptBlock={s.acceptBlock} connectionTitle={s.connectionTitle}
          bodyGuidance={bodyGuidance} showName={s.showName} openSession={s.openSession} openSettings={s.openSettings}
          onOpenMain={actions.openMain} onDismissIntro={actions.onDismissIntro} onJumpToHost={actions.jumpToHost}
          onSettingsFallback={actions.onSettingsFallback} onCloseAfterNav={actions.onCloseAfterNav}
          onAnswerPair={actions.answer}
        />
        <ToolsSection
          view={view} locale={locale} locked={s.locked} writing={s.writing} running={s.running} perform={actions.perform}
          sessionTitle={s.sessionTitle} connectorCliPath={props.connectorCliPath} connectorNodePath={props.connectorNodePath}
          installed={installed} onToggle={onCardToggle} onClientConfig={onClientConfig}
          manualBelow={manualBelow} reasonAbove={reasonAbove}
        />
        {manualBelow && <ManualPairing locale={locale} form={enableForm || undefined}>{connectCard}</ManualPairing>}

        {/* What is left comes before the task list, so it is never buried under a long history. */}
        {s.live && view.available && view.route?.availableLines === 0 && !routeSimulated(view.route) && !s.unconfigured
          && s.down?.kind !== 'restricted' && <p className="hb-banner hb-tone--warn">{localize(WAITING_FOR_LINES, locale)}</p>}
        {s.showUsage && !s.unconfigured && s.down?.kind !== 'restricted' && (
          <MeterSection route={view.route} live={s.live} now={s.now} sectionRef={refs.usageSectionRef}
            readFailed={s.usageReadFailed} history={s.received.usage?.meters} narrow={chrome.narrowPanel} locale={locale} />
        )}

        {s.showJobs && (
          <JobsSection
            view={view} locale={locale} live={s.live} remembered={s.remembered} canSend={s.canSend}
            locked={s.locked} writing={s.writing} jobsTitle={s.jobsTitle} sectionRef={refs.jobsSectionRef}
            shown={s.shown} queuedJobs={s.queuedJobs} workerShown={s.workerShown} matches={s.matches}
            queueFolded={s.queueFolded} listed={s.listed} preview={s.preview} folded={s.folded}
            olderCount={s.olderCount} unfinished={s.unfinished} reviewCount={s.reviewCount} failedRead={s.failedRead}
            parallel={s.parallel} cleanable={s.cleanable} cleanupAsk={s.cleanupAsk}
            cleanupToggleRef={refs.cleanupToggleRef} cleanupCancelRef={refs.cleanupCancelRef}
            finding={s.finding} findText={s.findText} findButtonRef={refs.findButtonRef}
            findInputRef={refs.findInputRef} findComposingRef={refs.findComposingRef}
            showQueue={s.showQueue} queueToggleRef={refs.queueToggleRef} cancels={s.cancels}
            confirming={s.confirming} openSession={s.openSession} subagentsOf={s.subagentsOf}
            onToggleCleanup={actions.onToggleCleanup} onCancelCleanup={actions.onCancelCleanup}
            onSubmitCleanup={actions.onSubmitCleanup} onOpenFind={actions.openFind} onCloseFind={actions.closeFind}
            onFindTextChange={actions.onFindTextChange} onToggleQueue={actions.onToggleQueue}
            onToggleHistory={actions.toggleHistory} onOpenWorker={actions.openMain}
            onInspectConversation={actions.openConversationFor} onAskJobAction={actions.onAskJobAction}
            onKeepJobAction={actions.onKeepJobAction} onCancelJob={actions.onCancelJob}
            onReconcileJob={actions.reconcileJob} onJobFocusChange={actions.onJobFocusChange}
            onJobTraceChange={actions.onJobTraceChange} onCopiedJobId={actions.onCopiedJobId}
          />
        )}

        <SettingsSection
          view={view} locale={locale} live={s.live} liveModel={s.liveModel} modelName={s.modelName}
          remembered={s.remembered} manualActive={s.manualActive} manualWithGrant={s.manualWithGrant}
          canSend={s.canSend} now={s.now} locked={s.locked} writing={s.writing} refreshing={s.refreshing}
          running={s.running} host={s.host} showUsage={s.showUsage} previousRouteFields={s.received.usage?.routeFields}
          lastSuccess={s.lastSuccess} lastEndpoint={s.lastEndpoint} connectedHint={connectedHint}
          parallel={s.parallel} parallelActive={s.parallelActive} foldersActive={s.foldersActive}
          parallelDraft={s.parallelDraft} parallelError={s.parallelError} foldersDraft={s.foldersDraft}
          foldersError={s.foldersError} disclosed={s.disclosed} hostDetailsRef={refs.hostDetailsRef}
          onDisclose={actions.disclose} onChangeParallel={actions.onChangeParallel}
          onChangeFolders={actions.onChangeFolders} onCopied={actions.copied}
        />
        {!manualBelow && connectCard}
      </div>

      <PanelFooter
        {...manageShared} manageId={s.manageId} manageOpen={s.manageOpen} showManagePage={s.showManagePage}
        manageToggleRef={refs.manageToggleRef} footerCloseRef={refs.footerCloseRef}
        onToggleManage={actions.onToggleManage} onClose={actions.onClose}
      />
    </section>
  )
}
