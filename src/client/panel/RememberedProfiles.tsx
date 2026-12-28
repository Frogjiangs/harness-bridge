/**
 * The tools that have access of their own (`--profile`): what each may do, whether it is connected, how to set it up and a
 * button that takes its access back. Shown only when there is one.
 */
import type { ComponentProps } from 'react'
import { t, type UiLocale } from '../i18n.ts'
import { formatGrantSession, type BridgeView, type PanelAction } from '../panel-jobs.ts'
import type { RememberedProfileView } from '../remote.ts'
import { ClientConfigWriter } from './ClientConfigWriter.tsx'
import { hasConnector, SetupCommand, StateTag } from './ClientConnectCard.tsx'
import {
  Chip, Section, buildClientQuickCommand, foldOnEscape, installedState, isSafeConnectorNodePath, isUserWritableClient, resolveClientId,
  type ActionPlan, type ClientConfigRunner,
} from './PanelPrimitives.tsx'
import type { ClientConnectCard } from './ClientConnectCard.tsx'

export type RememberedProfilesProps = {
  /** The session this panel belongs to; a grant for it reads 当前会话. */
  view: BridgeView
  profiles: readonly RememberedProfileView[]
  sessionTitle?: (sessionId: string) => string | undefined
  running: string | null
  locked: boolean
  writing: boolean
  locale: UiLocale
  perform: (key: string, action: PanelAction, plan: ActionPlan) => Promise<void>
  connectorCliPath?: string
  connectorNodePath?: string
  installed?: ComponentProps<typeof ClientConnectCard>['installed']
  onToggle?: ComponentProps<typeof ClientConnectCard>['onToggle']
  onClientConfig?: ClientConfigRunner
  /** The one tool whose setup is unfolded. */
  setupOpen: string | undefined
  onSetupOpen: (profile: string, open: boolean) => void
}

/** Whether the panel can write this tool's settings itself. */
export function canWriteFor(profile: string, view: BridgeView, connectorCliPath?: string, connectorNodePath?: string): boolean {
  const client = resolveClientId(profile)
  return Boolean(view.canWriteConfig && client && isUserWritableClient(client)
    && hasConnector(connectorCliPath) && isSafeConnectorNodePath(connectorNodePath, connectorCliPath))
}

const runKey = (profile: string) => `revoke-profile:${profile}`

/** A job it was still running has no known outcome: until the owner checks it, the grant's own session takes no new one,
 * from any tool. That session is often not the one this panel belongs to, so it is named. */
function reviewNote(v: BridgeView, row: RememberedProfileView, sessionTitle: RememberedProfilesProps['sessionTitle'], locale: UiLocale): string {
  const known = v.revokedProfile?.profile === row.profile ? v.revokedProfile : undefined
  const sessionId = known?.sessionId ?? row.sessionId
  const here = sessionId === v.sessionId
  const held = known ? known.needsReview : here ? v.jobs.some(job => job.needsReview === true) : undefined
  if (!sessionId || held === false) return ''
  if (here) {
    return held === 'unknown'
      ? t('当前会话的任务状态尚未查清；若有任务仍在运行，请稍后刷新并在当前会话核实，核实前当前会话暂停接单。',
        ' Task status for the current session could not be confirmed yet. If a task was still running, refresh shortly and check it here; this session takes no new ones until you do.', locale)
      : t('当前会话有任务待核实，核实前暂停接单。', ' The current session has a task to review and takes no new ones until you check it.', locale)
  }
  const name = formatGrantSession({ sessionId, write: row.write, isCurrentSession: false }, sessionTitle, locale)
  if (held === true) {
    return t(`「${name}」有任务待核实，请到那里核实，核实前该会话暂停接单。`,
      ` "${name}" has a task to review. Check it there; that session takes no new ones until you do.`, locale)
  }
  if (held === 'unknown') {
    return t(`「${name}」的任务状态尚未查清；若有任务仍在运行，请稍后刷新并到「${name}」核实，核实前该会话暂停接单。`,
      ` Task status for "${name}" could not be confirmed yet. If a task was still running, refresh shortly and check it in "${name}"; that session takes no new ones until you do.`, locale)
  }
  return t(`若当时有任务在跑，请到「${name}」核实，核实前该会话暂停接单。`,
    ` If a task was running, check it in "${name}"; that session takes no new ones until you do.`, locale)
}

function revokePlan(row: RememberedProfileView, sessionTitle: RememberedProfilesProps['sessionTitle']): ActionPlan {
  const { profile, version, unreadable } = row
  return {
    ...(unreadable ? {
      action: `清理 ${profile}`,
      actionEn: `Clean up ${profile}`,
      done: v => `已清理 ${profile} 的损坏记录。` + reviewNote(v, row, sessionTitle, 'zh'),
      doneEn: v => `Cleaned up the damaged record for ${profile}.` + reviewNote(v, row, sessionTitle, 'en'),
    } : {
      action: `撤销 ${profile}`,
      actionEn: `Revoke ${profile}`,
      done: v => `已撤销 ${profile}，并请求停止它派出的任务。T3 和其他工具的授权不变。`
        + reviewNote(v, row, sessionTitle, 'zh'),
      doneEn: v => `Revoked ${profile} and asked its running tasks to stop. T3 and your other tools keep their access.`
        + reviewNote(v, row, sessionTitle, 'en'),
    }),
    check: v => !v.rememberedProfiles?.some(r => r.profile === profile && r.version === version),
  }
}

/** How one tool gets its settings: written from here, or by a command. Kept on its row, so it is there whenever it is needed. */
function ToolSetup({ row, view, open, connectorCliPath, connectorNodePath, installed, locked, locale, onOpen, onToggle, onClientConfig }: {
  row: RememberedProfileView; open: boolean; onOpen: (profile: string, open: boolean) => void
} & Pick<RememberedProfilesProps, 'view' | 'connectorCliPath' | 'connectorNodePath' | 'installed' | 'locked' | 'locale' | 'onToggle' | 'onClientConfig'>) {
  const { profile } = row
  const client = resolveClientId(profile)
  const command = hasConnector(connectorCliPath) ? buildClientQuickCommand(client ?? 'generic', {
    connectorCliPath, connectorNodePath, profile, lang: locale,
  }) : ''
  const state = installedState(installed ?? [], client)
  const byHand = <SetupCommand command={command} locale={locale} tooOld={view.connectorTooOld} />
  return (
    <details className="hb-details hb-tool-setup" open={open} onKeyDown={foldOnEscape} onToggle={event => {
      if (event.target !== event.currentTarget) return
      if (event.currentTarget.open !== open) onOpen(profile, event.currentTarget.open)
      onToggle?.(event)
    }}>
      <summary className="hb-details-summary">
        {t(`设置 ${profile}`, `Configure ${profile}`, locale)}
        {state !== 'installed' && <StateTag state={state} locale={locale} />}
      </summary>
      <div className="hb-details-body">
        {onClientConfig && canWriteFor(profile, view, connectorCliPath, connectorNodePath)
          ? <ClientConfigWriter client={client!} profile={profile} view={view} locale={locale} locked={locked} onClientConfig={onClientConfig} fallbackCommand={byHand} />
          : byHand}
        {row.connected !== undefined && <p className="hb-hint hb-link-state" role="status" data-hb-link={row.connected ? 'on' : 'off'}>
          {row.connected ? t(`${profile} 已连上当前会话。`, `${profile} is connected to this chat.`, locale)
            // A tool's connector connects at its first call, not when the tool starts.
            : t(`未连接。配置好后，让 ${profile} 调用一次 bridge_health 就会连上。`, `Not connected. Once set up, have ${profile} call bridge_health once to connect.`, locale)}
        </p>}
      </div>
    </details>
  )
}

export function RememberedProfiles({
  view, profiles, sessionTitle, running, writing, locale, perform, setupOpen, onSetupOpen, ...setup
}: RememberedProfilesProps) {
  const { sessionId } = view
  const waiting = profiles.some(row => !row.unreadable && row.sessionId === sessionId && row.connected === false)
  return (
    <Section title={t('已授权的工具', 'Tools with access', locale)}>
      <ul className="hb-caps hb-profiles">
        {profiles.map(row => {
          const busy = running === runKey(row.profile)
          const here = row.sessionId === sessionId
          const label = row.unreadable
            ? busy ? t('正在清理…', 'Cleaning up…', locale) : t('清理', 'Clean up', locale)
            : busy ? t('正在撤销…', 'Revoking…', locale) : t('撤销', 'Revoke', locale)
          return (
            <li className="hb-cap hb-profile" key={row.profile} data-hb-tool={row.profile}>
              <div className="hb-cap-main">
                <span className="hb-cap-name">{row.profile}</span>
                <Chip tone={row.unreadable ? 'err' : row.write ? 'warn' : 'info'}>
                  {row.unreadable ? t('记录已损坏', 'Record damaged', locale)
                    : row.write ? t('可发单', 'Can send', locale) : t('只能查看', 'Read-only', locale)}
                </Chip>
                {!row.unreadable && row.connected !== undefined && <span className="hb-link-state" data-hb-link={row.connected ? 'on' : 'off'}>
                  {row.connected ? t('已连接', 'Connected', locale)
                    : here ? t('等它连上', 'Waiting to connect', locale) : t('未连接', 'Not connected', locale)}
                </span>}
                {!row.unreadable && <span className="hb-dim">
                  {formatGrantSession({ ...row, isCurrentSession: here }, sessionTitle)}
                </span>}
              </div>
              <button type="button" className={row.unreadable ? 'hb-btn' : 'hb-btn hb-btn--danger'} aria-label={`${label} ${row.profile}`}
                disabled={writing} onClick={() => void perform(runKey(row.profile), {
                  kind: 'revoke-profile', profile: row.profile, mode: row.unreadable ? 'cleanup' : 'revoke', version: row.version,
                }, revokePlan(row, sessionTitle))}>
                {label}
              </button>
              {view.canEnrollProfile && here && !row.unreadable && (
                <ToolSetup row={row} view={view} locale={locale} open={setupOpen === row.profile} onOpen={onSetupOpen} {...setup} />
              )}
            </li>
          )
        })}
      </ul>
      {/* The open setup says the same, by the tool's own name. */}
      {waiting && setupOpen === undefined && <p className="hb-hint">
        {t('设置好以后重启工具，让它调用一次 bridge_health，就会连上。', 'After setup, restart the tool and have it call bridge_health once to connect.', locale)}
      </p>}
    </Section>
  )
}
