/**
 * Harness Bridge task timeline for DSH 0.3.0-rc.2 / 0.4.0: pure presentational view.
 *
 * Mounted inside BridgePanel job rows via `<TraceView trace={job.trace} />`.
 * The main controller bundles `src/client/*.css` into `__BRIDGE_CSS__`; this
 * component never imports CSS, never touches sessions or model inputs, and only
 * renders whitelisted public facts built by the zero-dependency `./trace-model.ts`.
 */
import { useId, useRef, useState, useSyncExternalStore, type KeyboardEvent } from 'react'
import {
  COMPACT_CAUSE,
  buildTraceModel,
  formatClockShort,
  resolveCompactEndpoint,
  traceErrorLabel,
  type JobTrace,
  type ReadonlyJobTrace,
  type TracePhase,
  type TraceStep,
} from './trace-model.ts'
import { getUiLocale, localize, subscribeUiLocale, t, type UiLocale } from './i18n.ts'

export { traceErrorLabel, type JobTrace, type ReadonlyJobTrace, type TracePhase, type TraceStep }

export interface TraceViewProps {
  trace?: JobTrace | ReadonlyJobTrace | null
  refreshShortcut?: boolean
  onExpandedChange?: (open: boolean) => void
  /**
   * One-line row for the 0.2.16 Bridge job list: `端点 · 排队 · 执行  详情 ⌄`.
   * No frame and no status (the job row already shows it); details expand below.
   */
  compact?: boolean
  /** Endpoint shown first in compact mode; falls back to the trace's own `endpoint`. */
  endpoint?: string
  /** Hide the compact queued wait duration when the enclosing job row already prints it. */
  hideWait?: boolean
  /** The owner has confirmed this task stopped. Only changes what an `uncertain` task says; its recorded reason stays. */
  stopConfirmed?: boolean
  /** Optional explicit UI locale; defaults to the shared reactive UI locale store. */
  locale?: UiLocale
}

export function TraceView({ trace, refreshShortcut, onExpandedChange, compact, endpoint, hideWait, stopConfirmed, locale: localeProp }: TraceViewProps) {
  const subscribedLocale = useSyncExternalStore(subscribeUiLocale, getUiLocale, getUiLocale)
  const locale = localeProp ?? subscribedLocale
  const model = buildTraceModel(trace, Date.now(), stopConfirmed === true)
  const panelId = useId()
  const toggleRef = useRef<HTMLButtonElement>(null)
  const [open, setOpen] = useState(false)
  const idKey = model?.safeId ?? ''
  const [seenId, setSeenId] = useState(idKey)
  if (idKey !== seenId) {
    setSeenId(idKey)
    setOpen(false)
  }

  if (model === null) return null

  function changeOpen(value: boolean) {
    setOpen(value)
    onExpandedChange?.(value)
  }

  function handleKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key !== 'Escape') return
    if (event.nativeEvent.isComposing || event.keyCode === 229) {
      event.stopPropagation()
      return
    }
    if (open) {
      event.preventDefault()
      event.stopPropagation()
      changeOpen(false)
      toggleRef.current?.focus()
    }
  }

  const regionLabel = model.safeId
    ? t(`任务 ${model.safeId} 时间线详情`, `Task ${model.safeId} timeline details`, locale)
    : t('任务时间线详情', 'Task timeline details', locale)

  if (compact) {
    const where = resolveCompactEndpoint(endpoint, trace)
    const compactFacts = hideWait
      ? model.compactFacts.filter(fact => !fact.startsWith('已等 ') && fact !== '等待首字' && !/^Waited\b/i.test(fact) && !/^Waiting for first/i.test(fact))
      : model.compactFacts
    const facts = where !== null ? [where, ...compactFacts] : compactFacts
    const stuckTone = model.tone === 'err' ? 'err' : 'warn'
    const cause = model.errorFact
    return (
      <div className="hb-trace hb-trace--compact" lang={locale === 'en' ? 'en' : 'zh-CN'} data-hb-state={model.effectiveState} data-hb-tone={model.tone} onKeyDown={handleKeyDown}>
        <div className="hb-trace-line">
          <span className="hb-trace-facts">
            {facts.map((fact, i) => (
              <span key={i} className={i === 0 && where !== null ? 'hb-trace-fact hb-trace-endpoint' : 'hb-trace-fact'}>
                {i === 0 && where !== null ? fact : localize(fact, locale)}
              </span>
            ))}
          </span>
          <button
            ref={toggleRef}
            type="button"
            className="hb-trace-toggle"
            title={refreshShortcut ? t('按 Shift+R 原位刷新任务状态', 'Press Shift+R to refresh task status in place', locale) : undefined}
            aria-keyshortcuts={refreshShortcut ? 'Shift+R' : undefined}
            aria-expanded={open}
            aria-controls={open ? panelId : undefined}
            aria-label={model.safeId ? t(`任务 ${model.safeId} 详情`, `Task ${model.safeId} details`, locale) : t('任务详情', 'Task details', locale)}
            onClick={() => changeOpen(!open)}
          >
            {t('详情', 'Details', locale)}<span className="hb-trace-caret" aria-hidden="true" />
          </button>
        </div>

        {open && (
          <div id={panelId} className={`hb-trace-detail hb-trace-tone--${stuckTone}`} role="region" aria-label={regionLabel}>
            {model.stuckStage !== null && (
              <p className="hb-trace-stuck">
                <span className="hb-trace-stuck-k">{t('停在', 'Stopped at', locale)}</span>
                <span>{localize(model.stuckStage, locale)}</span>
              </p>
            )}
            <ol className="hb-trace-rows" aria-label={t('阶段时间线', 'Stage timeline', locale)}>
              {model.rows.filter(row => row.kind !== 'pending').map(row => {
                const stuck = row.key === model.stuckKey
                const note = row.kind === 'missing' ? '' : row.detail.replace(/首响/g, '首字')
                return (
                  <li
                    key={row.key}
                    className={`hb-trace-row hb-trace-row--${row.kind}${stuck ? ' hb-trace-row--stuck' : ''}`}
                    aria-current={stuck ? 'step' : undefined}
                  >
                    <span className="hb-trace-row-dot" aria-hidden="true" />
                    <span className="hb-trace-row-main">
                      <span className="hb-trace-row-title">{localize(row.title, locale)}</span>
                      {note !== '' && <span className="hb-trace-row-note">{localize(note, locale)}</span>}
                    </span>
                    {row.at !== null ? (
                      <time className="hb-trace-row-time" dateTime={new Date(row.at).toISOString()}>
                        {formatClockShort(row.at)}
                      </time>
                    ) : (
                      <span className="hb-trace-row-time hb-trace-row-time--missing">
                        {row.kind === 'skipped' ? t('未发生', 'Not reached', locale) : t('未记录', 'Not recorded', locale)}
                      </span>
                    )}
                  </li>
                )
              })}
            </ol>
            {model.gap && (
              <p className="hb-trace-note">{t('中间有记录缺失，缺的步骤写「未记录」，不按 0 计。', 'Some timeline records are missing; omitted steps are marked "Not recorded" instead of 0.', locale)}</p>
            )}
            {cause !== null && (
              <p className="hb-trace-cause">
                <span className="hb-trace-cause-k">{t('原因', 'Reason', locale)}</span>
                <span>{localize((cause.code !== null ? COMPACT_CAUSE.get(cause.code) : undefined) ?? cause.label, locale)}</span>
                {cause.code !== null && (
                  <>
                    <span className="hb-trace-cause-k">{t('代码', 'Code', locale)}</span>
                    <code className="hb-trace-code">{cause.code}</code>
                  </>
                )}
              </p>
            )}
            <p className={`hb-trace-next hb-trace-tone--${model.nextTone}`}>{localize(model.nextStep, locale)}</p>
          </div>
        )}
      </div>
    )
  }

  return (
    <div className="hb-trace" lang={locale === 'en' ? 'en' : 'zh-CN'} data-hb-state={model.effectiveState} data-hb-tone={model.tone} onKeyDown={handleKeyDown}>
      <button
        ref={toggleRef}
        type="button"
        className="hb-trace-toggle"
        title={refreshShortcut ? t('按 Shift+R 原位刷新任务状态', 'Press Shift+R to refresh task status in place', locale) : undefined}
        aria-keyshortcuts={refreshShortcut ? 'Shift+R' : undefined}
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        onClick={() => changeOpen(!open)}
      >
        <span className="hb-trace-toggle-main">
          <span className="hb-trace-caret" aria-hidden="true">▸</span>
          <span className="hb-trace-heading">{t('时间线', 'Timeline', locale)}</span>
          <span className={`hb-trace-badge hb-trace-tone--${model.tone}`}>{localize(model.statusLabel, locale)}</span>
          {model.badges.map(badge => (
            <span key={badge.label} className={`hb-trace-badge hb-trace-badge--soft hb-trace-tone--${badge.tone}`}>
              {localize(badge.label, locale)}
            </span>
          ))}
        </span>
        <span className="hb-trace-summary">
          <span className="hb-trace-digest">{model.digest.map(item => localize(item, locale)).join(' · ')}</span>
          <span className="hb-trace-cue">{open ? t('收起', 'Collapse', locale) : t('展开', 'Expand', locale)}</span>
        </span>
      </button>

      {open && (
        <div id={panelId} className="hb-trace-body" role="region" aria-label={regionLabel}>
          {model.gap && (
            <p className="hb-trace-alert hb-trace-tone--warn" role="note">
              {t('时间线存在记录空缺：部分中间阶段可能遗漏，缺失项标为「未知」，不按 0 计。', 'Timeline has missing records: some intermediate stages may be omitted and are marked "Unknown" instead of 0.', locale)}
            </p>
          )}

          <dl className="hb-trace-metrics" aria-label={t('阶段耗时', 'Stage timings', locale)}>
            {model.metrics.map(item => (
              <div key={item.key} className="hb-trace-metric">
                <dt className="hb-trace-metric-k">{localize(item.label, locale)}</dt>
                <dd className={item.tone ? `hb-trace-metric-v hb-trace-tone--${item.tone}` : 'hb-trace-metric-v'}>
                  {localize(item.value, locale)}
                </dd>
              </div>
            ))}
          </dl>

          <ol className="hb-trace-list" aria-label={t('阶段时间线', 'Stage timeline', locale)}>
            {model.rows.map(row => (
              <li key={row.key} className={`hb-trace-step hb-trace-step--${row.kind}`}>
                <span className="hb-trace-dot" aria-hidden="true" />
                <div className="hb-trace-step-body">
                  <div className="hb-trace-step-head">
                    <span className="hb-trace-step-title">{localize(row.title, locale)}</span>
                    <span className="hb-trace-step-bucket">{localize(row.bucket, locale)}</span>
                    {row.at !== null ? (
                      <time className="hb-trace-time" dateTime={new Date(row.at).toISOString()}>
                        {row.timeLabel}
                      </time>
                    ) : (
                      <span className="hb-trace-time hb-trace-time--missing">{localize(row.timeLabel, locale)}</span>
                    )}
                  </div>
                  <p className="hb-trace-step-detail">{localize(row.detail, locale)}</p>
                </div>
              </li>
            ))}
          </ol>

          {model.errorFact !== null && (
            <div className={`hb-trace-box hb-trace-error hb-trace-tone--${model.isTimeout && model.state !== 'failed' ? 'warn' : 'err'}`}>
              <p className="hb-trace-box-line">
                <strong className="hb-trace-box-label">{t('错误', 'Error', locale)}</strong>
                <span>{localize(model.errorFact.label, locale)}</span>
              </p>
              {model.errorStage !== null && (
                <p className="hb-trace-box-meta">{t('定位阶段：', 'Stage: ', locale)}{localize(model.errorStage, locale)}</p>
              )}
            </div>
          )}

          <div className={`hb-trace-box hb-trace-next hb-trace-tone--${model.nextTone}`}>
            <p className="hb-trace-box-line">
              <strong className="hb-trace-box-label">{t('下一步', 'Next', locale)}</strong>
              <span>{localize(model.nextStep, locale)}</span>
            </p>
          </div>

          <p className="hb-trace-foot">
            <span>{t('任务编号：', 'Task ID: ', locale)}{model.safeId ?? t('未知', 'Unknown', locale)}</span>
            <span aria-hidden="true">·</span>
            <span>{t('仅展示脱敏阶段事实', 'Sanitized stage facts only', locale)}</span>
          </p>
        </div>
      )}
    </div>
  )
}
