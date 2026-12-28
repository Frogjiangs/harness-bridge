/**
 * Harness Bridge task timeline for DSH 0.3.0-rc.2 / 0.4.0: pure presentational view.
 *
 * Mounted inside BridgePanel job rows via `<TraceView trace={job.trace} />`: one line,
 * `端点 · 排队 · 执行  详情 ⌄`, with no frame and no status (the job row already shows it);
 * details expand below.
 * The main controller bundles `src/client/*.css` into `__BRIDGE_CSS__`; this
 * component never imports CSS, never touches sessions or model inputs, and only
 * renders whitelisted public facts built by the zero-dependency `./trace-model.ts`.
 */
import { memo, useId, useMemo, useRef, useState, useSyncExternalStore, type KeyboardEvent } from 'react'
import {
  SHORT_CAUSE,
  buildTraceModel,
  formatClockShort,
  resolveEndpoint,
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
  /** Endpoint shown first; falls back to the trace's own `endpoint`. */
  endpoint?: string
  /** Hide the queued wait duration when the enclosing job row already prints it. */
  hideWait?: boolean
  /** The owner has confirmed this task stopped. Only changes what an `uncertain` task says; its recorded reason stays. */
  stopConfirmed?: boolean
  /** Optional explicit UI locale; defaults to the shared reactive UI locale store. */
  locale?: UiLocale
  /** Collapses an expanded timeline when the enclosing job row is hidden (e.g. filtered out by search). */
  hidden?: boolean
}

const TERMINAL_TRACE_STATES = new Set([
  'completed', 'failed', 'cancelled', 'uncertain', 'timeout', 'timed_out', 'timed-out', 'overdue',
])

export const TraceView = memo(function TraceView({ trace, refreshShortcut, onExpandedChange, endpoint, hideWait, stopConfirmed, locale: localeProp, hidden }: TraceViewProps) {
  const subscribedLocale = useSyncExternalStore(subscribeUiLocale, getUiLocale, getUiLocale)
  const locale = localeProp ?? subscribedLocale
  const rawState = trace && typeof trace === 'object' && typeof (trace as { state?: unknown }).state === 'string'
    ? (trace as { state: string }).state.trim().toLowerCase()
    : ''
  const nowArg = TERMINAL_TRACE_STATES.has(rawState) ? 0 : Date.now()
  const model = useMemo(
    () => buildTraceModel(trace, nowArg, stopConfirmed === true),
    [trace, nowArg, stopConfirmed, locale],
  )
  const panelId = useId()
  const toggleRef = useRef<HTMLButtonElement>(null)
  const [open, setOpen] = useState(false)
  const idKey = model?.safeId ?? ''
  const [seenId, setSeenId] = useState(idKey)
  if (idKey !== seenId) {
    setSeenId(idKey)
    setOpen(false)
  }
  if (hidden && open) {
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

  const where = resolveEndpoint(endpoint, trace)
  const durations = hideWait
    ? model.facts.filter(fact => !fact.startsWith('已等 ') && fact !== '等待首字' && !/^Waited\b/i.test(fact) && !/^Waiting for first/i.test(fact))
    : model.facts
  const facts = where !== null ? [where, ...durations] : durations
  const stuckTone = model.tone === 'err' ? 'err' : 'warn'
  const cause = model.errorFact
  return (
    <div className="hb-trace" lang={locale === 'en' ? 'en' : 'zh-CN'} data-hb-state={model.effectiveState} data-hb-tone={model.tone} onKeyDown={handleKeyDown}>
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
            {model.rows.map(row => {
              const stuck = row.key === model.stuckKey
              const note = row.detail.replace(/首响/g, '首字')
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
              <span>{localize((cause.code !== null ? SHORT_CAUSE.get(cause.code) : undefined) ?? cause.label, locale)}</span>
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
})
