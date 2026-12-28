/**
 * Non-scrolling panel header: title, EN/ZH language toggle, optional refresh button, close button, and live status strip.
 */
import { Fragment, memo, type ReactNode } from 'react'
import { localize, t, toggleUiLocale, type UiLocale } from '../i18n.ts'
import type { Tone } from '../panel-meters.ts'
import { Chip, CloseIcon, RefreshIcon } from './PanelPrimitives.tsx'

export type PanelHeaderProps = {
  titleId: string
  close: (restoreFocus?: boolean) => void
  locale: UiLocale
  status?: ReactNode
  children?: ReactNode
}

export type SessionHeaderStatusProps = {
  locale: UiLocale
  stale: boolean
  badge: { label: string; tone: Tone }
  load: readonly string[]
  receivedAt: number
  confirmedAt: string
  narrowPanel: boolean
  usageReadFailed: boolean
  refreshing: boolean
  hasLastRead: boolean
}

export type RefreshButtonProps = {
  locale: UiLocale
  locked: boolean
  refreshing: boolean
  onRefresh: () => void
}

export const PanelHeader = memo(function PanelHeader({ titleId, close, status, locale, children }: PanelHeaderProps) {
  return (
    <header className="hb-header hb-header--panel" data-hb="header">
      <h2 className="hb-title" data-hb="title" id={titleId}>{t('任务桥接', 'Task Bridge', locale)}</h2>
      <div className="hb-header-actions">
        <button
          type="button"
          className="hb-lang-btn"
          data-hb="lang-toggle"
          aria-label={locale === 'en' ? 'Switch to Chinese' : 'Switch to English'}
          title={locale === 'en' ? 'Switch to Chinese' : 'Switch to English'}
          onClick={() => { toggleUiLocale() }}
        >
          {locale === 'en' ? '中文' : 'EN'}
        </button>
        {children}
        <button type="button" className="hb-btn hb-btn--icon hb-close" data-hb="close"
          aria-label={t('关闭面板', 'Close panel', locale)} onClick={() => close()}>
          <CloseIcon />
        </button>
      </div>
      {status ?? <p className="hb-subtitle">{t('Harness Bridge · 仅作用于当前会话', 'Harness Bridge · This session only', locale)}</p>}
    </header>
  )
})

export const SessionHeaderStatus = memo(function SessionHeaderStatus({
  locale, stale, badge, load, receivedAt, confirmedAt, narrowPanel, usageReadFailed, refreshing, hasLastRead,
}: SessionHeaderStatusProps) {
  const chipLabel = stale ? t('连接未确认', 'Connection unconfirmed', locale) : localize(badge.label, locale)
  const chipTone: Tone = stale ? 'muted' : badge.tone
  return (
    <div className="hb-status hb-snapshot">
      {!load.length ? <Chip tone={chipTone}>{chipLabel}</Chip> : (
        <span className="hb-status-main">
          <Chip tone={chipTone}>{chipLabel}</Chip>
          <span className="hb-status-load">
            {load.map((part, i) => <Fragment key={part}>{i > 0 && ' · '}<span>{localize(part, locale)}</span></Fragment>)}
          </span>
        </span>
      )}
      <span className="hb-status-meta">
        <time dateTime={new Date(receivedAt).toISOString()}>{confirmedAt}</time>{t(' 更新', ' updated', locale)}
        {!narrowPanel && usageReadFailed ? <span className="hb-status-meta-warn">{t('（用量未更新）', ' (usage stale)', locale)}</span> : null}
      </span>
      <span className="hb-sr-only" role="status">{!stale && !refreshing &&
        (usageReadFailed
          ? `${hasLastRead ? t('状态已刷新。', 'Status refreshed. ', locale) : ''}${localize('没读到订阅用量。', locale)}`
          : hasLastRead ? t('状态已刷新。', 'Status refreshed.', locale) : '')}</span>
    </div>
  )
})

export const RefreshButton = memo(function RefreshButton({ locale, locked, refreshing, onRefresh }: RefreshButtonProps) {
  return (
    /* Its own refresh keeps it focusable (aria-disabled), so focus never falls out of the dialog. */
    <button type="button" className="hb-btn hb-btn--icon hb-refresh" data-hb="refresh"
      disabled={locked && !refreshing}
      aria-label={t('刷新状态', 'Refresh status', locale)}
      aria-disabled={locked || undefined}
      aria-busy={refreshing || undefined}
      title={t('刷新状态（Shift+R）', 'Refresh status (Shift+R)', locale)}
      onClick={() => {
        if (locked) return
        onRefresh()
      }}>
      <RefreshIcon />
    </button>
  )
})
