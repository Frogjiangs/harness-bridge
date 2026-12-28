/**
 * Collapsible on-demand disclosures at the bottom of the panel body:
 * 1. Connection & access (parallel/folders switches, connection summary, session details)
 * 2. Diagnostics (read-only smart routing + host capabilities)
 * 3. Rules
 */
import { memo, useId, useRef, type ReactNode, type RefObject } from 'react'
import { localize, t, type UiLocale } from '../i18n.ts'
import { LIVE_NAME, redact } from '../panel-errors.ts'
import {
  CAPABILITY_NAMES,
  FOLDERS_SCOPE,
  LIVE_SCOPE,
  disableLabel,
  parallelChoices,
  parallelLabel,
  parallelNow,
  type BridgeJob,
  type BridgeView,
  type CopyResult,
  type Disclosure,
  type HostDiagnostics,
  workerAccess,
} from '../panel-jobs.ts'
import {
  ROUTES,
  clock,
  expiry,
  modeText,
  money,
  pickedText,
  routeFields,
  type RouteFields,
  type RouteView,
} from '../panel-meters.ts'
import type { ParallelView } from '../remote.ts'
import { Chip, CopyButton, Section } from './PanelPrimitives.tsx'

const RECEIPT_STATES = new Map([['ok', '已完成'], ['refused', '被拒绝'], ['cancelled', '已取消']])

export function ParallelControl({ value, pending, error, available, effective, locked, refreshing, locale, onChange }: {
  value: { enabled: boolean; max: number }; pending: boolean; error: string | null; available: boolean
  effective: number | undefined; locked: boolean; refreshing: boolean; locale: UiLocale
  onChange: (next: { enabled: boolean; max: number }) => void
}) {
  const hintId = useId()
  const maxId = useId()
  const switchRef = useRef<HTMLInputElement>(null)
  return (
    <div className="hb-parallel" role="group" aria-label={t('同时派多笔', 'Parallel tasks', locale)} aria-describedby={hintId} aria-busy={pending || undefined}>
      <div className="hb-parallel-row">
        <label className="hb-switch-label">
          <input ref={switchRef} type="checkbox" role="switch" className="hb-switch hb-parallel-switch" checked={value.enabled}
            disabled={locked && !pending && !(refreshing && value.enabled)} aria-disabled={pending || undefined}
            onChange={e => { if (!pending) onChange({ enabled: e.currentTarget.checked, max: value.max }) }} />
          <span>{t('T3 可以同时派多笔', 'Allow T3 to run parallel tasks', locale)}</span>
        </label>
        <span className="hb-parallel-limit">
          <label className="hb-parallel-max-label" htmlFor={maxId}>{t('最多', 'Up to', locale)}</label>
          <select id={maxId} className="hb-select hb-parallel-max" value={value.max} aria-label={t('最多几个工作会话', 'Max work sessions', locale)}
            disabled={!value.enabled || (locked && !pending)} aria-disabled={pending || undefined}
            onChange={e => { if (!pending) onChange({ enabled: value.enabled, max: Number(e.currentTarget.value) }) }}>
            {parallelChoices(value.max).map(n => <option key={n} value={n}>{localize(parallelLabel(n), locale)}</option>)}
          </select>
          <span>{t('个工作会话', 'work sessions', locale)}</span>
        </span>
      </div>
      <p className="hb-hint" id={hintId}>
        {pending ? t('正在保存…', 'Saving…', locale)
          : value.enabled ? t('会自动新建会话，权限和当前会话一样，随时可关。同时跑得越多，订阅额度用得越快。', 'Opens work sessions automatically with the same permissions; toggle off anytime. More concurrent tasks consume subscription quota faster.', locale)
          : t('已关闭：T3 只在当前会话里一笔一笔做。', 'Off: T3 runs tasks one at a time in this session.', locale)}
        {!pending && value.enabled && !available && t(' 只对记住本机、可发单的连接生效。', ' Applies only to remembered connections with send permission.', locale)}
        {!pending && value.enabled && available && effective !== undefined && effective < value.max
          && localize(parallelNow(value.max, effective), locale)}
      </p>
      {error && <p className="hb-error-text" role="alert">{localize(error, locale)}</p>}
    </div>
  )
}

/** One switch for this machine's remembered connection: T3 opens work sessions in folders it names itself. */
export function FoldersControl({ value, pending, error, locked, parallel, available, locale, onChange }: {
  value: boolean; pending: boolean; error: string | null; locked: boolean; parallel: boolean; available: boolean; locale: UiLocale
  onChange: (next: boolean) => void
}) {
  const hintId = useId()
  // Off can always be reached; on needs the work sessions it is about.
  const blocked = !value && !parallel
  return (
    <div className="hb-parallel" role="group" aria-label={t('T3 自己选文件夹', 'Let T3 choose folders', locale)} aria-busy={pending || undefined}>
      <div className="hb-parallel-row">
        <label className="hb-switch-label">
          <input type="checkbox" role="switch" className="hb-switch hb-folders-switch" checked={value} aria-describedby={hintId}
            disabled={(locked && !pending) || blocked} aria-disabled={pending || undefined}
            onChange={e => { if (!pending) onChange(e.currentTarget.checked) }} />
          <span>{t('T3 可以自己选文件夹', 'Allow T3 to pick folders', locale)}</span>
        </label>
      </div>
      <p className="hb-hint" id={hintId}>
        {pending ? t('正在保存…', 'Saving…', locale)
          : blocked ? t('要先打开上面的「T3 可以同时派多笔」。', 'Enable "Allow T3 to run parallel tasks" above first.', locale)
          : value ? t('T3 派活时自己指定文件夹、自己开新会话，不用再输码或换绑。它只能改那个文件夹里的文件，碰不到你自己的会话。关掉时，桥接器会请求停止在这些文件夹里运行的任务。', 'T3 can specify a folder and open a new work session without re-pairing or switching sessions. It can only access that folder and cannot touch your own sessions. Turning this off requests stopping tasks in those folders.', locale)
          : t('已关闭：新会话只能用当前会话的文件夹。打开一次就行，以后换会话也不用再开。', 'Off: new work sessions use only this session\'s folder. Turn on once to keep it across sessions.', locale)}
        {!pending && value && !available && t(' 只对记住本机、可发单的连接生效。', ' Applies only to remembered connections with send permission.', locale)}
      </p>
      {error && <p className="hb-error-text" role="alert">{localize(error, locale)}</p>}
    </div>
  )
}

/** Session, model and bridge facts: needed now and then, so they open on demand. */
export function SessionDetails({ view, live, liveModel, modelName, locale, onCopied }: {
  view: BridgeView; live: boolean; liveModel: boolean; modelName: string; locale: UiLocale
  onCopied: (what: string, result: CopyResult, whatEn?: string) => void
}) {
  const sessionRef = useId()
  const aliasRef = useId()
  const alias = view.enabled && view.alias !== '' && (view.connected || view.remembered === true || view.pending !== undefined)
  const profilesOnly = !view.enabled && view.canEnrollProfile === true && (view.profileCount ?? 0) > 0
  return (
    <dl className="hb-kv hb-details-body">
      <dt className="hb-k">{t('会话', 'Session', locale)}</dt>
      <dd className="hb-v hb-id-line">
        <code className="hb-mono hb-id" id={sessionRef}>{view.sessionId}</code>
        <CopyButton value={view.sessionId} what="会话编号" whatEn="session ID" target={sessionRef} locale={locale} onResult={result => onCopied('会话编号', result, 'session ID')} />
      </dd>
      <dt className="hb-k">{t('模型', 'Model', locale)}</dt>
      <dd className="hb-v">
        {liveModel ? localize(LIVE_NAME, locale) : (live ? t(`未切到「${LIVE_NAME}」`, `Not switched to "${LIVE_NAME}" (Smart Subscription)`, locale) : modelName)}
      </dd>
      <dt className="hb-k">{t('桥接', 'Bridge', locale)}</dt>
      <dd className="hb-v"><Chip tone={view.enabled ? 'ok' : profilesOnly ? 'info' : 'muted'} wrap={profilesOnly}>{
        view.enabled ? t('已启用', 'Enabled', locale)
          : profilesOnly ? t('对已授权的工具开启', 'On for the tools with access', locale)
          : t('已关闭（默认）', 'Off (default)', locale)
      }</Chip></dd>
      {alias && (
        <>
          <dt className="hb-k">{t('连接名', 'Connection name', locale)}</dt>
          <dd className="hb-v hb-id-line">
            <code className="hb-mono hb-id" id={aliasRef}>{view.alias}</code>
            <CopyButton value={view.alias} what="连接名" whatEn="connection name" target={aliasRef} locale={locale} onResult={result => onCopied('连接名', result, 'connection name')} />
          </dd>
        </>
      )}
      {/* Remembered sessions already state their session scope in 授权 above; avoid repeating it here. */}
      {(!view.remembered || live) && (
        <>
          <dt className="hb-k">{t('范围', 'Scope', locale)}</dt>
          <dd className="hb-v">{view.remembered ? t('真实订阅', 'Live subscription', locale) : !live ? t('仅当前会话', 'This session only', locale) : localize(LIVE_SCOPE, locale)}</dd>
        </>
      )}
    </dl>
  )
}

export function RouteInfo({ route, live, previousFields, locale }: { route?: RouteView; live: boolean; previousFields?: RouteFields; locale: UiLocale }) {
  const fields = route === undefined ? previousFields : routeFields(route)
  if (fields === undefined) return (
    <Section title={t('智能路由（只读）', 'Smart routing (read-only)', locale)} className="hb-route">
      <p className="hb-hint">{t('暂未读到线路状态。', 'Route status not available yet.', locale)}</p>
    </Section>
  )
  const active = typeof route?.active === 'string' ? route.active : ''
  const receipt = route?.lastReceipt
  const receiptState = receipt ? RECEIPT_STATES.get(receipt.state) ?? '待核实' : ''
  return (
    <Section title={t('智能路由（只读）', 'Smart routing (read-only)', locale)} className="hb-route">
      <dl className="hb-kv hb-kv--pairs">
        <dt className="hb-k">{t('模式', 'Mode', locale)}</dt>
        <dd className="hb-v">{route ? localize(modeText(route.mode), locale) : t('未核实', 'Unverified', locale)}</dd>
        {fields.protocol === undefined ? <>
          <dt className="hb-k">{t('当前线路', 'Current route', locale)}</dt>
          <dd className="hb-v">{!route ? t('未核实', 'Unverified', locale) : active ? localize(ROUTES.get(active) ?? redact(active, 64), locale) : t('暂未选择', 'Not selected', locale)}</dd>
        </> : <>
          <dt className="hb-k">{t('在途', 'Active', locale)}</dt>
          <dd className="hb-v">{!route ? t('未核实', 'Unverified', locale) : active ? redact(active, 64) : t('无', 'None', locale)}</dd>
          <dt className="hb-k">{t('最近派发', 'Last used', locale)}</dt>
          <dd className="hb-v">{!route ? t('未核实', 'Unverified', locale) : typeof route.lastUsed === 'string' ? redact(route.lastUsed, 64) : t('本次启动后暂无', 'None since launch', locale)}</dd>
          {fields.receipt && <>
            <dt className="hb-k">{t('上次回执', 'Last receipt', locale)}</dt>
            <dd className="hb-v">{receipt ? <>{receipt.endpointId
              ? redact(receipt.endpointId, 64)
              : localize(ROUTES.get(receipt.route) ?? redact(receipt.route, 64), locale)} · {
              receipt.state === 'refused' ? t('被拒绝', 'Refused', locale) : localize(receiptState, locale)
            }</> : t('未核实', 'Unverified', locale)}</dd>
          </>}
        </>}
        {pickedText((route as { picked?: unknown } | undefined)?.picked, route?.mode) !== '' && (
          <>
            <dt className="hb-k">{t('改线', 'Override', locale)}</dt>
            <dd className="hb-v">{localize(pickedText((route as { picked?: unknown } | undefined)?.picked, route?.mode), locale)}</dd>
          </>
        )}
        {fields.fixed && (
          <>
            <dt className="hb-k">{t('固定线路', 'Fixed route', locale)}</dt>
            <dd className="hb-v">{route?.fixed ? localize(ROUTES.get(route.fixed) ?? redact(route.fixed, 64), locale) : t('未核实', 'Unverified', locale)}</dd>
          </>
        )}
        {!live && route?.budget && (
          <>
            <dt className="hb-k">{t('付费额度', 'Paid budget', locale)}</dt>
            <dd className="hb-v">{route.budget.active ? t(`已授权 · 可用 ${money(route.budget.available)}`, `Authorized · ${money(route.budget.available)} left`, locale) : t('未授权', 'Not authorized', locale)}</dd>
          </>
        )}
      </dl>
    </Section>
  )
}

export function HostInfo({ host, locale }: { host: HostDiagnostics; locale: UiLocale }) {
  const version = redact(host.bridgeVersion, 64) || t('未知', 'Unknown', locale)
  const caps = Array.isArray(host.capabilities) ? host.capabilities.slice(0, 12) : []
  return (
    <Section title={t('宿主诊断', 'Host diagnostics', locale)} className="hb-host">
      <dl className="hb-kv">
        <dt className="hb-k">{t('Bridge 版本', 'Bridge version', locale)}</dt>
        <dd className="hb-v hb-mono">{version}</dd>
        <dt className="hb-k">Smart Flash</dt>
        <dd className="hb-v">
          <Chip tone={host.flashAvailable ? 'ok' : 'warn'}>{host.flashAvailable ? t('已加载', 'Loaded', locale) : t('未加载', 'Not loaded', locale)}</Chip>
        </dd>
      </dl>
      {caps.length > 0 ? (
        <ul className="hb-caps" aria-label={t('宿主能力列表', 'Host capabilities', locale)}>
          {caps.map((cap, i) => {
            const id = redact(cap.id, 64) || `cap-${i}`
            const label = CAPABILITY_NAMES.get(id)
            const ver = typeof cap.version === 'string' ? redact(cap.version, 32) : ''
            return (
              <li className="hb-cap" key={`${id}:${i}`}>
                <div className="hb-cap-main">
                  <span className="hb-cap-name">{label ? localize(label, locale) : id}</span>
                  {label && <span className="hb-mono hb-dim">{id}</span>}
                  {ver !== '' && <span className="hb-cap-ver hb-mono">{ver}</span>}
                </div>
                <Chip tone={cap.available ? 'ok' : 'warn'}>{cap.available ? t('可用', 'Available', locale) : t('不可用', 'Unavailable', locale)}</Chip>
              </li>
            )
          })}
        </ul>
      ) : (
        <p className="hb-hint">{t('宿主暂未上报额外能力。', 'Host has not reported additional capabilities.', locale)}</p>
      )}
    </Section>
  )
}

export type SettingsSectionProps = {
  view: BridgeView
  locale: UiLocale
  live: boolean
  liveModel: boolean
  modelName: string
  remembered: boolean
  manualActive: boolean
  manualWithGrant: boolean
  canSend: boolean
  now: number
  locked: boolean
  writing: boolean
  refreshing: boolean
  running: string | null
  host: HostDiagnostics | undefined
  showUsage: boolean
  previousRouteFields: RouteFields | undefined
  lastSuccess: BridgeJob | undefined
  lastEndpoint: string | undefined
  connectedHint: ReactNode
  parallel: ParallelView | undefined
  parallelActive: boolean
  foldersActive: boolean
  parallelDraft: { enabled: boolean; max: number } | null
  parallelError: string | null
  foldersDraft: boolean | null
  foldersError: string | null
  disclosed: Readonly<Record<Disclosure, boolean>>
  hostDetailsRef: RefObject<HTMLDetailsElement | null>
  onDisclose: (which: Disclosure, open: boolean) => void
  onChangeParallel: (next: { enabled: boolean; max: number }) => void
  onChangeFolders: (enabled: boolean) => void
  onCopied: (what: string, result: CopyResult, whatEn?: string) => void
}

export const SettingsSection = memo(function SettingsSection({
  view, locale, live, liveModel, modelName, remembered, manualActive, manualWithGrant, canSend,
  now, locked, writing, refreshing, running, host, showUsage, previousRouteFields,
  lastSuccess, lastEndpoint, connectedHint, parallel, parallelActive, foldersActive,
  parallelDraft, parallelError, foldersDraft, foldersError, disclosed, hostDetailsRef,
  onDisclose, onChangeParallel, onChangeFolders, onCopied,
}: SettingsSectionProps) {
  const connectionRows: ReactNode[] = []
  if (remembered) {
    connectionRows.push(
      <dt className="hb-k" key="scope-k">{t('授权', 'Grant', locale)}</dt>,
      <dd className="hb-v" key="scope-v">{t('已记住本机', 'Remembered', locale)} · {foldersActive ? localize(FOLDERS_SCOPE, locale) : t('仅当前会话', 'This session only', locale)}</dd>,
    )
  }
  if (view.connected || remembered) {
    connectionRows.push(
      <dt className="hb-k" key="perm-k">{t('权限', 'Access', locale)}</dt>,
      <dd className="hb-v hb-summary-line" key="perm-v">
        {manualWithGrant && (view.sessionLinks!.manual === 'write') !== workerAccess(view) ? <>
          <Chip tone={workerAccess(view) ? 'warn' : 'info'}>{workerAccess(view) ? t('记住本机可发单', 'Remembered: can send', locale) : t('记住本机只能查看', 'Remembered: read-only', locale)}</Chip>
          <Chip tone={workerAccess(view) ? 'info' : 'warn'}>{workerAccess(view) ? t('手动配对只能查看', 'Manual pairing: read-only', locale) : t('手动配对可发单', 'Manual pairing: can send', locale)}</Chip>
        </> : <Chip tone={canSend ? 'warn' : 'info'}>
          {canSend ? t('可发单', 'Can send', locale) : t('只能查看', 'Read-only', locale)}
        </Chip>}
        {live && canSend && <span className="hb-dim">{t('任务只用订阅额度，不扣官方余额', 'Tasks use subscription quota only; official balance is not billed', locale)}</span>}
      </dd>,
    )
  }
  if (view.connected && (!remembered || manualActive)) {
    connectionRows.push(
      <dt className="hb-k" key="term-k">{manualWithGrant ? t('手动配对有效期', 'Manual pairing term', locale) : t('有效期', 'Duration', locale)}</dt>,
      <dd className="hb-v hb-summary-line" key="term-v">
        {view.extended === true ? (
          <>
            <Chip tone="info">{t('本次保持 12 小时', 'Keep connected 12h', locale)}</Chip>
            <span className="hb-dim">{t('断开、停用或重启即失效，可随时撤销', 'Expires on disconnect, disable, or restart; revocable anytime', locale)}</span>
          </>
        ) : (
          <Chip tone="muted">{t('默认（空闲 5 分钟 / 累计 30 分钟）', 'Default (5 min idle / 30 min max)', locale)}</Chip>
        )}
        {typeof view.expiresAt === 'number' && <span className="hb-dim">{localize(expiry(view.expiresAt, now), locale)}</span>}
      </dd>,
    )
  }
  if (lastSuccess) {
    connectionRows.push(
      <dt className="hb-k" key="ok-k">{t('上次成功', 'Last completed', locale)}</dt>,
      <dd className="hb-v hb-summary-line" key="ok-v">
        <Chip tone="ok">{t('已完成', 'Completed', locale)}</Chip>
        {lastEndpoint && <span className="hb-mono hb-summary-endpoint">{lastEndpoint}</span>}
        <span className="hb-mono hb-summary-job" title={lastSuccess.id}>{lastSuccess.id}</span>
        <span className="hb-dim">{clock(lastSuccess.updatedAt, true)}</span>
      </dd>,
    )
  }

  return (
    <div className="hb-disclosures">
      <details className="hb-details" open={disclosed.details}
        onToggle={e => onDisclose('details', e.currentTarget.open)}>
        <summary className="hb-details-summary">{t('连接与授权', 'Connection & access', locale)}</summary>
        <div className="hb-details-body">
          {parallel && (
            <ParallelControl value={parallelDraft ?? { enabled: parallel.enabled, max: parallel.max }}
              pending={running === 'parallel'} error={parallelError} locked={locked} refreshing={refreshing}
              available={parallel.available !== false} effective={parallel.effective} locale={locale}
              onChange={onChangeParallel} />
          )}
          {parallel?.folders !== undefined && (
            <FoldersControl value={foldersDraft ?? parallel.folders} pending={running === 'folders'} error={foldersError}
              locked={parallel.folders ? writing : locked} parallel={parallel.enabled} available={parallel.available !== false} locale={locale}
              onChange={onChangeFolders} />
          )}
          {connectionRows.length > 0 && <dl className="hb-kv">{connectionRows}</dl>}
          {connectedHint}
          <SessionDetails view={view} live={live} liveModel={liveModel} modelName={modelName} locale={locale} onCopied={onCopied} />
        </div>
      </details>
      {(host || showUsage) && (
        <details ref={hostDetailsRef} className="hb-details" open={disclosed.host} onToggle={e => onDisclose('host', e.currentTarget.open)}>
          <summary className="hb-details-summary">{t('诊断', 'Diagnostics', locale)}</summary>
          <div className="hb-details-body">
            {showUsage && <RouteInfo route={view.route} live={live} previousFields={previousRouteFields} locale={locale} />}
            {host && <HostInfo host={host} locale={locale} />}
          </div>
        </details>
      )}
      <details className="hb-details" open={disclosed.rules} onToggle={e => onDisclose('rules', e.currentTarget.open)}>
        <summary className="hb-details-summary">{t('规则', 'Rules', locale)}</summary>
        <ul className="hb-rules" aria-label={t('桥接规则', 'Bridge rules', locale)}>
          {remembered ? (
            <>
              <li className="hb-rule">
                {foldersActive
                  ? t('已记住本机：T3 下次自动连上，直到你撤销；已允许同时派多笔，并可自己选文件夹开新会话。', 'Remembered device: T3 auto-connects until you revoke it; parallel tasks and custom folder work sessions are enabled.', locale)
                  : parallelActive
                    ? t('已记住本机：T3 下次自动连上，直到你撤销；已允许同时派多笔，新工作会话只用当前会话的文件夹。', 'Remembered device: T3 auto-connects until you revoke it; parallel tasks are enabled using this session\'s folder.', locale)
                    : t('已记住本机，仅限当前会话：T3 下次用本会话时自动连上，直到你撤销。', 'Remembered device (this session only): T3 auto-connects to this session until you revoke it.', locale)}
              </li>
              <li className="hb-rule">
                {t(`在「管理连接」选「${view.remember ? '撤销记住本机' : '撤销本机授权'}」可停止自动连接。要同时断开手动配对，请选「${disableLabel(view, 'zh')}」。请以任务状态为准。`, `Choose "${view.remember ? 'Revoke remembered device' : 'Revoke device grant'}" under Manage connection to stop auto-connect, or "${disableLabel(view, 'en')}" to disconnect manual pairings too. Always check task status.`, locale)}
              </li>
              <li className="hb-rule">{t('待核实的任务先在 DSH 看清楚；桥接不会自动重发。', 'Inspect tasks pending review in DSH first; the bridge never auto-resends.', locale)}</li>
            </>
          ) : (
            <>
              <li className="hb-rule">{t('连接空闲 5 分钟或累计 30 分钟自动断开；开着面板不会延长。', 'Connections auto-disconnect after 5 min idle or 30 min total; keeping this panel open does not extend it.', locale)}</li>
              {live && <li className="hb-rule">{t('配对时勾选「本次保持连接 12 小时」最长保持 12 小时；断开、停用或 DSH 重启即失效，你可随时撤销。', 'Checking "Keep connected for 12 hours" during pairing lasts up to 12 hours; it expires on disconnect, disable, or DSH restart and can be revoked anytime.', locale)}</li>}
              <li className="hb-rule">{t('配对等待码有效约 10 分钟，输码框只在工具发起配对期间出现。', 'Pairing codes expire in ~10 min; the code box only appears while a tool is requesting a pair.', locale)}</li>
              <li className="hb-rule">{t('断开或到期不等于任务已完成，以任务状态为准；待核实的任务先在 DSH 看清楚，桥接不会自动重发。', 'Disconnecting or expiring does not mean tasks finished—follow task status. Inspect tasks pending review in DSH; the bridge never auto-resends.', locale)}</li>
              <li className="hb-rule">{t('换会话或来了新的配对请求，已填的码和勾选都会清空；每次配对都从只读和默认时长开始。', 'Switching sessions or receiving a new request clears entered codes and checkboxes; every pairing starts read-only with default duration.', locale)}</li>
            </>
          )}
          {(view.canEnrollProfile || !!view.rememberedProfiles?.length) && (
            <li className="hb-rule">{t('每个工具的授权各自独立，撤销一个不影响其他工具。同一会话有任务待核实时，所有工具暂停发新任务。', 'Each tool has its own access; revoking one leaves the others. If a task in the same session needs your review, all tools pause new tasks.', locale)}</li>
          )}
          <li className="hb-rule">{t('主会话里接入的工具和你看到的是同一份上下文，私事另开对话说。', 'Tools connected to this session share the main session context with you; use a separate chat for private topics.', locale)}</li>
        </ul>
      </details>
    </div>
  )
})
