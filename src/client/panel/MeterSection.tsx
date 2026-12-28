/**
 * Subscription remaining-quota section (`订阅剩余`) with multi-account grouping, slim progress bars,
 * usable=false protection, Escape collapse, and React.memo / useMemo render isolation.
 */
import { memo, useId, useMemo, useRef, useState, type KeyboardEvent, type RefObject } from 'react'
import { localize, t, type UiLocale } from '../i18n.ts'
import { redact } from '../panel-errors.ts'
import {
  LIVE_ROUTES,
  METER_FLAGS,
  PAYG_ROUTE_IDS,
  ROUTES,
  clampPercent,
  compactTail,
  isRecord,
  isSubscriptionMeterEntry,
  meterIsExhausted,
  accountMeter,
  meterModel,
  meterSource,
  meterPriority,
  pickedText,
  routeLine,
  routeSimulated,
  summarizeFolded,
  summarizeMoreAccounts,
  tightestRow,
  type MeterModel,
  type Reading,
  type RouteView,
} from '../panel-meters.ts'
import { Chip, Section, isImeKey } from './PanelPrimitives.tsx'

export type DisplayMeter = MeterModel & {
  itemKey: string
  moreEntries?: DisplayMeter[]
}

export type MeterSectionProps = {
  route?: RouteView
  live: boolean
  now: number
  sectionRef: RefObject<HTMLElement | null>
  readFailed: boolean
  history?: Record<string, unknown>
  narrow: boolean
  locale: UiLocale
}

export function summarizeGroupAccounts(own: readonly Record<string, unknown>[], each: readonly DisplayMeter[]): Reading | undefined {
  const exhausted = own.map(a => accountMeter(a)).map(m => isRecord(m) && meterIsExhausted(m))
  const exhaustedCount = exhausted.filter(Boolean).length
  if (exhaustedCount === own.length) return { text: '额度用完', tone: 'warn' }
  if (exhaustedCount > 0) {
    const others = each.filter((_, idx) => !exhausted[idx])
    const otherIssue = summarizeFolded(others)
    return otherIssue
      ? { text: `${exhaustedCount}/${own.length} 额度用完 · ${otherIssue.text}`, tone: otherIssue.tone === 'err' ? 'err' : 'warn' }
      : { text: `${exhaustedCount}/${own.length} 额度用完`, tone: 'warn' }
  }
  return summarizeFolded(each)
}

/** What is left, as a bar; the number beside it is what screen readers get. */
export const Bar = memo(function Bar({ remaining, slim, muted, warn }: { remaining: number; slim?: boolean; muted?: boolean; warn?: boolean }) {
  const level = muted ? 'muted' : (warn || remaining < 25) ? 'warn' : 'ok'
  return (
    <span className={slim ? `hb-bar hb-bar--${level} hb-meter-bar hb-meter-bar--slim` : `hb-bar hb-bar--${level}`} aria-hidden="true">
      <span className="hb-bar-fill" style={{ width: `${clampPercent(remaining)}%` }} />
    </span>
  )
})

export const MeterItem = memo(function MeterItem({ meter, narrow, locale }: { meter: DisplayMeter; narrow: boolean; locale: UiLocale }) {
  const [expanded, setExpanded] = useState(false)
  const detailId = useId()
  const toggleRef = useRef<HTMLButtonElement>(null)

  function handleExpandKeyDown(e: KeyboardEvent<HTMLLIElement>) {
    if (e.key !== 'Escape' || !expanded) return
    if (isImeKey(e)) {
      e.stopPropagation()
      return
    }
    e.preventDefault()
    e.stopPropagation()
    setExpanded(false)
    toggleRef.current?.focus()
  }

  if (meter.groupHeader) {
    return (
      <li className="hb-meter hb-meter--group">
        <div className="hb-meter-head">
          <span className="hb-meter-group-name">{localize(meter.name, locale)}</span>
          {meter.status && <Chip tone={meter.status.tone ?? 'muted'}>{localize(meter.status.text, locale)}</Chip>}
        </div>
      </li>
    )
  }
  if (meter.moreEntries && meter.moreEntries.length > 0) {
    const summaryTone = meter.status?.tone === 'err' ? ' hb-tone--err'
      : meter.status?.tone === 'warn' ? ' hb-tone--warn' : ''
    return (
      <li className="hb-meter" onKeyDown={expanded ? handleExpandKeyDown : undefined}>
        <button
          ref={toggleRef}
          type="button"
          className="hb-meter-compact"
          aria-expanded={expanded}
          aria-controls={expanded ? detailId : undefined}
          onClick={() => setExpanded(v => !v)}
        >
          <span className="hb-meter-compact-text">
            <span className="hb-meter-compact-name">{localize(meter.name, locale)}</span>
            {!expanded && meter.status && (
              <>
                {' '}
                <span className={`hb-meter-compact-meta${summaryTone}`}>· {localize(meter.status.text, locale)}</span>
              </>
            )}
          </span>
          <span className="hb-meter-compact-caret" aria-hidden="true" />
        </button>
        {expanded && (
          <ul className="hb-meter-expand hb-meters" id={detailId}>
            {meter.moreEntries.map(sub => <MeterItem key={sub.itemKey} meter={sub} narrow={narrow} locale={locale} />)}
          </ul>
        )}
      </li>
    )
  }
  const compact = narrow || meter.account === true
  const dimmed = meter.stale || meter.historical === true
  const tight = compact ? tightestRow(meter.rows) : undefined
  const canExpand = compact && (meter.rows.length > 0 || meter.facts.length > 0 || meter.checked !== undefined)
  const unavailableFresh = !meter.historical && meter.usable === false
    && (meter.status === undefined || meter.status.tone === 'ok')
  const unavailableStale = !meter.historical && meter.stale && meter.usable === false
    && meter.status?.text === localize('待更新', locale)
  const effectiveStatus: Reading | undefined = unavailableFresh
    ? { text: '暂不可用', tone: 'warn' }
    : unavailableStale
      ? { text: '暂不可用 · 待更新', tone: 'warn' }
      : meter.status

  if (compact) {
    if (!canExpand) {
      const metaTone = effectiveStatus?.tone === 'err' ? ' hb-tone--err'
        : effectiveStatus?.tone === 'warn' ? ' hb-tone--warn'
        : effectiveStatus?.tone === 'muted' ? ' hb-tone--muted' : ''
      return (
        <li className={dimmed ? 'hb-meter hb-meter--stale' : 'hb-meter'}>
          <div className="hb-meter-compact hb-meter-compact--plain">
            <span className="hb-meter-compact-text">
              <span className="hb-meter-compact-name">{localize(meter.name, locale)}</span>
              {effectiveStatus && <>{' '}<span className={`hb-meter-compact-meta${metaTone}`}>· {localize(effectiveStatus.text, locale)}</span></>}
            </span>
          </div>
        </li>
      )
    }
    // A used-up quota says 「额度用完」 (with recovery time if known); never 「0% · 待更新」 or 「额度用完」 on read failure.
    const isReadFailStatus = effectiveStatus?.text === localize('没读到用量，会自动再查', locale)
    const exhausted = !dimmed && !isReadFailStatus && (tight?.remaining === 0 || effectiveStatus?.text.startsWith(localize('额度用完', locale)))
    // A limit, a refused key, protection line, fault, paused/resting state or failed read outranks the window's reset time.
    const problem = !exhausted && (
      unavailableStale
      || (!dimmed && (effectiveStatus?.tone === 'warn' || effectiveStatus?.tone === 'err' || isReadFailStatus))
    ) ? effectiveStatus : undefined
    const tail = exhausted ? (meter.recovery ? `额度用完 · ${meter.recovery}` : '额度用完')
      : problem ? problem.text : tight ? compactTail(meter, tight) : effectiveStatus?.text ?? ''
    const tailTone = exhausted ? 'warn' : problem?.tone
    const low = !dimmed && !isReadFailStatus && (
      tight?.remaining !== undefined ? tight.remaining < 25 : tight?.tone === 'warn'
    )
    const showSlimBar = !narrow && meter.account === true
      && tight?.remaining !== undefined
      && effectiveStatus?.tone !== 'err'
      && !isReadFailStatus
    return (
      <li className={dimmed ? 'hb-meter hb-meter--stale' : 'hb-meter'} onKeyDown={expanded ? handleExpandKeyDown : undefined}>
        <button
          ref={toggleRef}
          type="button"
          className={showSlimBar ? 'hb-meter-compact hb-meter-compact--bar' : 'hb-meter-compact'}
          aria-expanded={expanded}
          aria-controls={expanded ? detailId : undefined}
          onClick={() => setExpanded(v => !v)}
        >
          <span className="hb-meter-compact-text">
            <span className="hb-meter-compact-name">{localize(meter.name, locale)}</span>
            {tight && !exhausted && (
              <>
                {' '}
                <span className={low ? 'hb-meter-compact-val hb-tone--warn' : 'hb-meter-compact-val'}>
                  {tight.srPrefix && <span className="hb-meter-prefix">{localize(tight.srPrefix, locale)}</span>}
                  {localize(tight.value, locale)}
                </span>
              </>
            )}
            {tail !== '' && <>{' '}<span className={tailTone ? `hb-meter-compact-meta hb-tone--${tailTone}` : 'hb-meter-compact-meta'}>· {localize(tail, locale)}</span></>}
          </span>
          {showSlimBar && <Bar remaining={tight.remaining!} slim muted={dimmed} warn={tight.tone === 'warn' || tailTone === 'warn'} />}
          <span className="hb-meter-compact-caret" aria-hidden="true" />
        </button>
        {expanded && (
          <div className="hb-meter-expand" id={detailId}>
            {(effectiveStatus || meter.checked) && (
              <div className="hb-meter-head">
                {effectiveStatus && <Chip tone={effectiveStatus.tone ?? 'muted'}>{localize(effectiveStatus.text, locale)}</Chip>}
                {meter.checked && <span className="hb-meter-time">{localize(meter.checked, locale)}</span>}
              </div>
            )}
            {meter.rows.length > 0 && (
              <ul className="hb-meter-rows">
                {meter.rows.map(row => (
                  <li className={row.tone ? `hb-meter-row hb-tone--${row.tone}` : 'hb-meter-row'} key={row.key}>
                    <span className="hb-meter-label">{localize(row.label, locale)}</span>{' '}
                    {row.remaining !== undefined && <Bar remaining={row.remaining} muted={dimmed} warn={row.tone === 'warn'} />}
                    <span className="hb-meter-value">
                      {row.srPrefix && <span className="hb-meter-prefix">{localize(row.srPrefix, locale)}</span>}
                      {localize(row.value, locale)}
                    </span>
                    {row.note && <>{' '}<span className="hb-meter-note">{localize(row.note, locale)}</span></>}
                  </li>
                ))}
              </ul>
            )}
            {meter.facts.length > 0 && (
              <p className="hb-meter-facts">
                {meter.facts.map((fact, i) => (
                  <span className={fact.tone ? `hb-meter-fact hb-tone--${fact.tone}` : 'hb-meter-fact'} key={`${i}:${fact.text}`}>
                    {i > 0 && <span className="hb-meter-separator" aria-hidden="true"> · </span>}{localize(fact.text, locale)}
                  </span>
                ))}
              </p>
            )}
          </div>
        )}
      </li>
    )
  }

  return (
    <li className={dimmed ? 'hb-meter hb-meter--stale' : 'hb-meter'}>
      <div className="hb-meter-head">
        <span className="hb-meter-name">{localize(meter.name, locale)}</span>
        {effectiveStatus && <Chip tone={effectiveStatus.tone ?? 'muted'}>{localize(effectiveStatus.text, locale)}</Chip>}
        {meter.checked && <span className="hb-meter-time">{localize(meter.checked, locale)}</span>}
      </div>
      {meter.rows.length > 0 && (
        <ul className="hb-meter-rows">
          {meter.rows.map(row => (
            <li className={row.tone ? `hb-meter-row hb-tone--${row.tone}` : 'hb-meter-row'} key={row.key}>
              <span className="hb-meter-label">{localize(row.label, locale)}</span>{' '}
              {row.remaining !== undefined && <Bar remaining={row.remaining} muted={dimmed} warn={row.tone === 'warn'} />}
              <span className="hb-meter-value">
                {row.srPrefix && <span className="hb-meter-prefix">{localize(row.srPrefix, locale)}</span>}
                {localize(row.value, locale)}
              </span>
              {row.note && <>{' '}<span className="hb-meter-note">{localize(row.note, locale)}</span></>}
            </li>
          ))}
        </ul>
      )}
      {meter.facts.length > 0 && (
        <p className="hb-meter-facts">
          {meter.facts.map((fact, i) => (
            <span className={fact.tone ? `hb-meter-fact hb-tone--${fact.tone}` : 'hb-meter-fact'} key={`${i}:${fact.text}`}>
              {i > 0 && <span className="hb-meter-separator" aria-hidden="true"> · </span>}{localize(fact.text, locale)}
            </span>
          ))}
        </p>
      )}
    </li>
  )
})

/**
 * What is left of each subscription. Go reports how much of a window is used, so what is left is
 * 100 - percent; Ollama reports its included balance (and allowance). A missing field says so, a
 * real zero shows as 0, and a reading that is no longer current is marked expired, never available.
 */
export const MeterSection = memo(function MeterSection({
  route, live, now, sectionRef, readFailed, history, narrow, locale,
}: MeterSectionProps) {
  const computed = useMemo(() => {
    const withheld = live && route !== undefined && routeSimulated(route)
    const source = readFailed ? history : live && !withheld ? meterSource(route) : route?.meters
    const listedSubs = (route as { subscriptionRoutes?: unknown } | undefined)?.subscriptionRoutes
    const subSet = Array.isArray(listedSubs) && listedSubs.every(x => typeof x === 'string') ? new Set(listedSubs) : null
    const isSubEntry = (key: string, value: unknown): boolean => {
      if (!live) return true
      if (isRecord(value) && value.billing === 'payg') return false
      if (PAYG_ROUTE_IDS.has(key)) return false
      if (subSet !== null) return subSet.has(key)
      return isRecord(value) ? isSubscriptionMeterEntry(key, value) : !PAYG_ROUTE_IDS.has(key)
    }
    const entries = !withheld && isRecord(source)
      ? Object.entries(source).filter(([key, value]) => !METER_FLAGS.has(key) && isSubEntry(key, value)).slice(0, 16)
      : []
    const listed = (route as { accounts?: unknown } | undefined)?.accounts
    const accountsByRoute = new Map<string, Record<string, unknown>[]>()
    if (!withheld && !readFailed && Array.isArray(listed)) {
      let count = 0
      for (const a of listed) {
        if (count >= 32) break
        if (isRecord(a) && typeof a.route === 'string' && isSubEntry(a.route, a.meter)) {
          let bucket = accountsByRoute.get(a.route)
          if (!bucket) {
            bucket = []
            accountsByRoute.set(a.route, bucket)
          }
          bucket.push(a)
          count++
        }
      }
    }
    const meters = entries.flatMap(([key, value]): DisplayMeter[] => {
      const own = accountsByRoute.get(key)
      if (!own || own.length < 2) {
        const account = own?.[0]
        const meter = account ? accountMeter(account, value) : value
        return [{
          ...meterModel(key, meter, live, now, readFailed), itemKey: `route:${key}`,
          ...(typeof account?.usable === 'boolean' ? { usable: account.usable } : {}),
        }]
      }
      const routeName = ROUTES.get(key) ?? redact(key, 24)
      const seenKey = new Map<string, number>()
      const each: DisplayMeter[] = own.map((a, i) => {
        const rawLabel = typeof a.label === 'string' ? a.label.trim() : ''
        const label = rawLabel === '' ? `${routeName} 账号 ${i + 1}`
          : rawLabel === '默认额度组' ? `${routeName} 默认账号`
          : redact(rawLabel, 32)
        const rawGroup = typeof a.group === 'string' ? a.group.trim() : ''
        const baseKey = rawGroup !== '' ? `acct:${key}:${rawGroup}:${label}` : `acct:${key}:${label}`
        const dup = seenKey.get(baseKey) ?? 0
        seenKey.set(baseKey, dup + 1)
        const itemKey = dup === 0 ? baseKey : `${baseKey}#${dup}`
        return {
          ...meterModel(key, accountMeter(a), live, now),
          account: true,
          name: label,
          itemKey,
          ...(typeof a.usable === 'boolean' ? { usable: a.usable } : {}),
        }
      })
      const groupRow: DisplayMeter = {
        itemKey: `group:${key}`,
        name: `${routeName} · ${own.length} 个账号`,
        status: summarizeGroupAccounts(own, each),
        rows: [], facts: [], stale: false, groupHeader: true,
      }
      if (each.length <= 2) return [groupRow, ...each]
      const top = [...each].sort((x, y) => meterPriority(x) - meterPriority(y)
        || (tightestRow(x.rows)?.remaining ?? 101) - (tightestRow(y.rows)?.remaining ?? 101))[0]!
      const rest = each.filter(m => m !== top)
      return [
        groupRow,
        top,
        {
          itemKey: `more:${key}`,
          name: `另 ${rest.length} 个账号`,
          status: summarizeMoreAccounts(rest),
          rows: [], facts: [], stale: false, account: true, moreEntries: rest,
        },
      ]
    })
    const entryKeys = new Set(entries.map(([name]) => name))
    const missing = live && entries.length > 0
      ? LIVE_ROUTES.filter(key => subSet?.has(key) !== false && !entryKeys.has(key)) : []
    const stale = meters.some(meter => meter.stale)
    const picked = pickedText((route as { picked?: unknown } | undefined)?.picked, route?.mode)
    return { withheld, subSet, entries, meters, missing, stale, picked }
  }, [route, live, now, readFailed, history, locale])

  if (!live && computed.entries.length === 0) return null
  const { withheld, subSet, meters, missing, stale, picked } = computed

  return (
    <Section title={t('订阅剩余', 'Subscriptions', locale)} className="hb-usage" sectionRef={sectionRef} focusable={live}
      aside={route && <span className="hb-route-line">{localize(routeLine(route), locale)}</span>}>
      {picked !== '' && <p className="hb-hint" data-hb="route-picked">{localize(picked, locale)}</p>}
      {(meters.length > 0 || missing.length > 0) && (
        <ul className="hb-meters">
          {meters.map(meter => <MeterItem key={meter.itemKey} meter={meter} narrow={narrow} locale={locale} />)}
          {missing.map(key => (
            <MeterItem key={`missing:${key}`} narrow={narrow} locale={locale} meter={{
              itemKey: `missing:${key}`,
              name: ROUTES.get(key) ?? key, status: { text: '未返回用量', tone: 'muted' }, rows: [], facts: [], stale: false,
            }} />
          ))}
        </ul>
      )}
      {readFailed && (
        <p className="hb-hint">
          <span className="hb-usage-error hb-tone--muted">{localize('没读到用量，会自动再查', locale)}</span>
          {meters.length > 0 ? localize('（灰色为上次读数）', locale) : ''}
        </p>
      )}
      {live && !readFailed && (withheld || meters.length === 0 || stale) && (
        <p className="hb-hint">
          {withheld ? t('这份用量没经订阅服务核实，先不显示。', 'Usage reading was not verified by the subscription service and is hidden.', locale)
            : subSet?.size === 0 ? t('没有订阅账号。任务只用订阅额度，不扣官方余额。', 'No subscription accounts configured. Tasks use subscription quota only; official balance is not billed.', locale)
            : meters.length === 0 ? t('订阅服务还没返回用量。', 'Subscription service has not returned usage yet.', locale)
            : t('灰色为上次读数，选路前自动重查，也可点 ↻ 刷新。', 'Grey shows previous readings; re-checked automatically before routing, or click ↻ to refresh.', locale)}
        </p>
      )}
    </Section>
  )
})
