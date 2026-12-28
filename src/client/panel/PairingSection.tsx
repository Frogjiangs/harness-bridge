/**
 * Upper-body status banners, pairing prompt, enable form, connection name, and disconnect guidance.
 */
import { Fragment, memo, useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { localize, t, type UiLocale } from '../i18n.ts'
import { LIVE_NAME, WORK_ROUTES_RESTRICTED, normalizeReasonCode, type ReasonDetail } from '../panel-errors.ts'
import {
  QUICK_ALIASES,
  aliasProblem,
  anyOf,
  connectedSessionProfiles,
  disconnectGuidanceModel,
  isSimulated,
  normalizeCode,
  type BridgeView,
  type CopyResult,
  type DisconnectGuidanceInput,
  type Notice,
} from '../panel-jobs.ts'
import type { LinesDown } from '../panel-meters.ts'
import type { RememberGrantView } from '../remote.ts'
import {
  Chip,
  Section,
  byPerson,
  consumeAliasLabel,
  foldOnEscape,
  isImeKey,
  joinAnyOf,
  rememberTypedAlias,
  type Gesture,
} from './PanelPrimitives.tsx'

export function DisconnectGuidance(props: DisconnectGuidanceInput & { locale: UiLocale }) {
  const { locale, ...input } = props
  const model = disconnectGuidanceModel(input)
  return model.tone ? (
    <p className={`hb-banner hb-tone--${model.tone}`}>
      {model.lead && <strong className="hb-strong">{localize(model.lead, locale)}</strong>}{localize(model.text, locale)}
    </p>
  ) : <p className="hb-text">{localize(model.text, locale)}</p>
}

export function ConnectionName({ name, resetKey, locale }: { name: string; resetKey?: number; locale: UiLocale }) {
  const value = useRef<HTMLElement>(null)
  const [message, setMessage] = useState<CopyResult | ''>('')
  const [lastReset, setLastReset] = useState(resetKey)
  if (resetKey !== lastReset) {
    setLastReset(resetKey)
    if (message !== '') setMessage('')
  }
  const [label] = useState(() => consumeAliasLabel(name))
  async function copy() {
    if (navigator.clipboard?.writeText) {
      try {
        await navigator.clipboard.writeText(name)
        setMessage('copied')
        return
      } catch { /* The local WebView can deny clipboard access; select the text instead. */ }
    }
    if (!value.current) return
    value.current.focus()
    const selection = window.getSelection()
    if (!selection) {
      setMessage('manual')
      return
    }
    const range = document.createRange()
    range.selectNodeContents(value.current)
    selection.removeAllRanges()
    selection.addRange(range)
    setMessage('selected')
  }
  const statusMessage = message === 'copied'
    ? t('已复制完整连接名。', 'Copied full connection name.', locale)
    : message === 'selected'
      ? t('已选中完整连接名，请按 Ctrl+C 复制。', 'Selected full connection name. Press Ctrl+C to copy.', locale)
      : message === 'manual'
        ? t('请手动选中完整连接名并复制。', 'Please select and copy the full connection name manually.', locale)
        : ''
  return (
    <div className="hb-connection">
      <span className="hb-label">{t('完整连接名', 'Full connection name', locale)}</span>
      <div className="hb-connection-row">
        {label !== '' && <span className="hb-connection-alias">{label} ·</span>}
        <code className="hb-connection-name hb-mono" data-hb="connection-name" tabIndex={0} ref={value}
          aria-label={t(`完整连接名：${name}`, `Full connection name: ${name}`, locale)}>{name}</code>
        <button type="button" className="hb-btn" onClick={() => void copy()}>{t('复制连接名', 'Copy name', locale)}</button>
      </div>
      {statusMessage && <p className="hb-hint" role="status">{statusMessage}</p>}
    </div>
  )
}

export function EnableForm({ live, ready, flashMissing, block, showBlock = true, locked, running, locale, onEnable }: {
  live: boolean; ready: boolean; flashMissing: boolean; block: string | null; showBlock?: boolean; locked: boolean; running: boolean; locale: UiLocale
  onEnable: (alias: string) => void
}) {
  const id = useId()
  const [alias, setAlias] = useState('')
  const [composing, setComposing] = useState(false)
  const problem = aliasProblem(alias)
  const shown = !composing && alias.trim() !== '' && problem !== null

  function onAliasKeyDown(e: KeyboardEvent<HTMLInputElement>) {
    if (e.key === 'Escape' && (composing || isImeKey(e))) {
      e.stopPropagation()
      return
    }
    if (e.key === 'Enter' && !composing && !isImeKey(e)) {
      e.preventDefault()
    }
  }

  return (
    <Section title={t('启用桥接', 'Enable bridge', locale)}>
      {live && (
        <ol className="hb-steps" aria-label={t('启用步骤', 'Setup steps', locale)}>
          <li className="hb-step">
            {flashMissing ? (
              locale === 'en'
                ? <>Load the Smart Flash plugin and choose "{LIVE_NAME}" (Smart Subscription) <Chip tone="warn">Not loaded</Chip></>
                : <>加载 Smart Flash 插件并选「{LIVE_NAME}」 <Chip tone="warn">未加载</Chip></>
            ) : (
              locale === 'en'
                ? <>Select model "{LIVE_NAME}" (Smart Subscription){' '}<Chip tone={ready ? 'ok' : 'warn'}>{ready ? 'Selected' : 'Not selected'}</Chip></>
                : <>选模型「{LIVE_NAME}」{' '}<Chip tone={ready ? 'ok' : 'warn'}>{ready ? '已选择' : '未选择'}</Chip></>
            )}
          </li>
          <li className="hb-step">{t('填别名并点「启用桥接」，复制完整连接名给你的工具。', 'Enter an alias, click "Enable bridge", and copy the full connection name to your tool.', locale)}</li>
          <li className="hb-step">{t('工具发起配对后，由你本人输入 6 位数字。', 'After your tool requests pairing, enter the 6-digit code yourself.', locale)}</li>
        </ol>
      )}
      <div className="hb-field">
        <label className="hb-label" htmlFor={id}>{t('会话别名', 'Session alias', locale)}</label>
        <input id={id} className="hb-input" data-hb="alias-input" value={alias} maxLength={64} autoComplete="off" spellCheck={false}
          aria-invalid={shown} aria-describedby={`${id}-hint`}
          onCompositionStart={() => setComposing(true)}
          onCompositionEnd={e => { setComposing(false); setAlias(e.currentTarget.value) }}
          onKeyDown={onAliasKeyDown}
          onChange={e => setAlias(e.currentTarget.value)} />
        <div className="hb-quick-row">
          <p className="hb-hint" id={`${id}-hint`}>{t('给这个会话起个名字（1–32 个字），方便在 T3、Cursor 等工具里认出它。', 'Give this session a name (1–32 characters) so you can recognize it in T3, Cursor, and other tools.', locale)}</p>
          <span className="hb-hint hb-quick-label">{t('快捷填入', 'Quick fill', locale)}</span>
          {QUICK_ALIASES.map(preset => {
            const label = localize(preset, locale)
            return (
              <button key={preset} type="button" className="hb-btn hb-btn--chip" disabled={locked}
                onClick={() => setAlias(label)}>
                {label}
              </button>
            )
          })}
        </div>
        {shown && <p className="hb-error-text" role="alert">{localize(problem, locale)}</p>}
      </div>
      <div className="hb-actions">
        <button type="button" className="hb-btn hb-btn--primary" data-hb="enable-submit" title={block ? localize(block, locale) : undefined} disabled={composing || problem !== null || block !== null || locked}
          onClick={() => {
            const trimmed = alias.trim()
            rememberTypedAlias(trimmed)
            onEnable(trimmed)
          }}>
          {running ? t('正在启用…', 'Enabling…', locale) : t('启用桥接', 'Enable bridge', locale)}
        </button>
        {block && showBlock ? <span className="hb-hint">{localize(block, locale)}</span>
          : !block && !composing && alias.trim() === '' ? <span className="hb-hint">{t('先填上面的会话别名。', 'Enter a session alias above first.', locale)}</span> : null}
      </div>
    </Section>
  )
}

export function PairPrompt({ pending, connected, strict, block, locked, running, locale, onAnswer }: {
  pending: { id: string; code: string }; connected: boolean; strict: boolean
  block: string | null; locked: boolean; running: string | null; locale: UiLocale
  onAnswer: (id: string, accept: boolean, allowSend: boolean, typed: string, extended?: boolean) => void
}) {
  const codeId = useId()
  const sendId = useId()
  const extId = useId()
  const promptRef = useRef<HTMLElement>(null)
  const [entered, setEntered] = useState('')
  const [allowSend, setAllowSend] = useState(false)
  const [extended, setExtended] = useState(false)
  const [scripted, setScripted] = useState(false)
  const [composing, setComposing] = useState(false)
  const expected = normalizeCode(pending.code)
  const typed = normalizeCode(entered)
  // The real bridge pairs with six digits only; the old simulation accepted 4–32 characters.
  const valid = strict ? /^\d{6}$/.test(expected) : expected.length >= 4 && expected.length <= 32
  const match = valid && !composing && typed === expected

  // Scroll the newly arrived pairing request into view without stealing focus.
  useEffect(() => {
    const el = promptRef.current
    if (!el || typeof el.scrollIntoView !== 'function') return
    const reduced = typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      && window.matchMedia('(prefers-reduced-motion: reduce)').matches
    el.scrollIntoView({ block: 'nearest', behavior: reduced ? 'auto' : 'smooth' })
  }, [])

  /** On the real bridge only the person's own typing and clicks count; anything scripted wipes the draft. */
  function byHand(event: Gesture): boolean {
    if (!strict || byPerson(event)) return true
    setScripted(true)
    setComposing(false)
    setEntered('')
    setAllowSend(false)
    setExtended(false)
    return false
  }
  function onCodeKeyDown(e: KeyboardEvent<HTMLInputElement>) {
    if (e.key === 'Escape' && (composing || isImeKey(e))) {
      e.stopPropagation()
      return
    }
    // Enter in the code field must never confirm pairing by accident.
    if (e.key === 'Enter' && !composing && !isImeKey(e)) {
      e.preventDefault()
    }
  }
  function onCheckKeyDown(e: KeyboardEvent<HTMLInputElement>) {
    if (e.key === 'Enter' && !isImeKey(e)) {
      e.preventDefault()
    }
  }
  // Never hint whether a partial entry is right: the code must come from T3, not from guessing here.
  const status: Notice | null = !valid
    ? { tone: 'err', text: t('这个请求的校验码格式异常，只能拒绝。', 'This pairing code format is invalid; reject the request.', locale) }
    : scripted ? { tone: 'err', text: t('检测到不是你亲手完成的输入或点击，已清空。请看着工具显示的校验码亲手输入。', 'Non-manual input or click detected; fields cleared. Type the code shown in your tool yourself.', locale) }
    : composing ? { tone: 'muted', text: t('输入法组字中…', 'Composing IME input…', locale) }
    : typed === '' ? null
    : typed.length < expected.length ? { tone: 'muted', text: t(`已输入 ${typed.length}/${expected.length} 位。`, `Entered ${typed.length}/${expected.length} digits.`, locale) }
    : match ? { tone: 'ok', text: t('校验码一致。', 'Verification code matches.', locale) }
    : { tone: 'err', text: t('校验码不一致。若这不是你刚在工具里发起的请求，请拒绝。', 'Code does not match. Reject if you did not just initiate this from your tool.', locale) }
  return (
    <Section title={t('工具请求配对', 'Tool pairing request', locale)} className="hb-pair" dataHb="pair" sectionRef={promptRef}>
      <p className="hb-text">
        {strict
          ? t('请亲自输入工具显示的 6 位数字，10 分钟内有效。不是你发起的请拒绝。', 'Enter the 6-digit code shown in your tool yourself (valid for 10 min). Reject if you did not initiate this.', locale)
          : t('输入工具显示的校验码。如果不是你发起的请求，请拒绝。', 'Enter the verification code shown in your tool. Reject if you did not initiate this request.', locale)}
      </p>
      {connected && <p className="hb-banner hb-tone--warn">{t('本会话已有工具连接。若这不是你本人发起的新请求，请拒绝。', 'A tool is already connected to this session. Reject if you did not start a new request.', locale)}</p>}
      <div className="hb-field">
        <label className="hb-label" htmlFor={codeId}>
          {t('工具显示的校验码', 'Verification code shown in your tool', locale)}
          {valid ? t(`（${expected.length} 位）`, ` (${expected.length} digits)`, locale) : ''}
        </label>
        <input id={codeId} className="hb-input hb-input--code" data-hb="pair-code-input" value={entered} maxLength={64} disabled={!valid}
          autoComplete="off" autoCorrect="off" autoCapitalize="characters" spellCheck={false}
          inputMode={/^\d+$/.test(expected) ? 'numeric' : 'text'} aria-invalid={status?.tone === 'err'}
          onCompositionStart={e => { if (byHand(e)) setComposing(true) }}
          onCompositionEnd={e => {
            if (!byHand(e)) return
            setComposing(false)
            setScripted(false)
            setEntered(e.currentTarget.value)
          }}
          onKeyDown={onCodeKeyDown}
          onChange={e => {
            if (!byHand(e)) return
            setScripted(false)
            setEntered(e.currentTarget.value)
          }} />
        {status && <p className={`hb-code-status hb-tone--${status.tone}`} role="status">{status.text}</p>}
      </div>
      <label className="hb-check">
        <input type="checkbox" className="hb-checkbox" data-hb="pair-allow-send" checked={allowSend} aria-describedby={sendId}
          onKeyDown={onCheckKeyDown}
          onChange={e => { if (byHand(e)) setAllowSend(e.currentTarget.checked) }} />
        <span className="hb-check-label">{t('允许这个工具发送和取消任务', 'Allow this tool to send and cancel tasks', locale)}</span>
      </label>
      <p className="hb-hint" id={sendId}>
        {strict
          ? t('默认只能查看。勾选后这个工具可发单，任务只用订阅额度，不扣官方余额。DSH 里的操作仍由你审批。', 'Read-only by default. Check to let this tool send tasks. Tasks use subscription quota only; official balance is not billed. You still approve actions in DSH.', locale)
          : t('不勾选时，这个工具只能查看状态。', 'When unchecked, this tool can only read status.', locale)}
      </p>
      {strict && (
        <>
          <label className="hb-check">
            <input type="checkbox" className="hb-checkbox" data-hb="pair-extended" checked={extended} aria-describedby={extId}
              onKeyDown={onCheckKeyDown}
              onChange={e => { if (byHand(e)) setExtended(e.currentTarget.checked) }} />
            <span className="hb-check-label">{t('本次保持连接 12 小时', 'Keep connected for 12 hours', locale)}</span>
          </label>
          <p className="hb-hint" id={extId}>
            {t('默认空闲 5 分钟 / 累计 30 分钟。断开、停用或 DSH 重启即失效，本人可随时撤销。', 'Default is 5 min idle / 30 min max. Expires on disconnect, disable, or DSH restart; revocable anytime.', locale)}
          </p>
        </>
      )}
      <div className="hb-actions">
        <button type="button" className="hb-btn hb-btn--primary" data-hb="pair-confirm" disabled={!match || block !== null || locked}
          onClick={e => { if (byHand(e)) onAnswer(pending.id, true, allowSend, typed, strict && extended) }}>
          {running === 'pair:accept' ? t('正在确认…', 'Confirming…', locale) : t('确认配对', 'Confirm pairing', locale)}
        </button>
        <button type="button" className="hb-btn" data-hb="pair-reject" disabled={locked && running !== 'read'} onClick={() => onAnswer(pending.id, false, false, '', false)}>
          {running === 'pair:reject' ? t('正在拒绝…', 'Rejecting…', locale) : t('拒绝', 'Reject', locale)}
        </button>
        {block && <span className="hb-hint">{localize(block, locale)}</span>}
      </div>
    </Section>
  )
}

/**
 * The other way in, for T3 Code and for those who want to type a code themselves. One line until asked for: whoever connects
 * a tool with the form above never needs it. `children`: settings for tools that pair by code.
 */
export function ManualPairing({ form, locale, children }: { form: ReactNode; locale: UiLocale; children?: ReactNode }) {
  return (
    <details className="hb-details hb-manual-pairing" data-hb="manual-pairing" onKeyDown={foldOnEscape}>
      <summary className="hb-details-summary">{t('T3 Code，或用六位数字手动配对', 'T3 Code, or pair with a six-digit code', locale)}</summary>
      <div className="hb-details-body">
        {form ?? <p className="hb-hint">{t('请先处理上面的提示，再启用桥接。', 'Fix the issue above first, then enable the bridge.', locale)}</p>}
        {children}
      </div>
    </details>
  )
}

export type PairingSectionProps = {
  /** Tools get their access right below, so what concerns only manual pairing is left to its own line there. */
  toolsBelow: boolean
  view: BridgeView
  locale: UiLocale
  live: boolean
  locked: boolean
  running: string | null
  readSeq: number
  /** Shown here, in full, where tools cannot be given access. */
  enableForm: ReactNode
  otherRememberedGrant: RememberGrantView | undefined
  otherMainName: string | undefined
  otherReviews: number
  intro: boolean
  hasParallel: boolean
  flashMissing: boolean
  wrongLiveModel: boolean
  unconfigured: boolean
  reconnectWhileBusy: boolean
  canParallelDispatch: boolean
  down: LinesDown | undefined
  showUsage: boolean
  reasonInfo: ReasonDetail
  stillAllowed: readonly string[]
  hostCanJump: boolean
  acceptBlock: string | null
  connectionTitle: string
  bodyGuidance: ReactNode
  showName: boolean
  openSession?: (sessionId: string) => boolean
  openSettings?: () => boolean | Promise<boolean>
  onOpenMain: (sessionId: string) => void
  onDismissIntro: (openDetails: boolean) => void
  onJumpToHost: () => void
  onSettingsFallback: () => void
  onCloseAfterNav: () => void
  onAnswerPair: (id: string, accept: boolean, allowSend: boolean, typed: string, extended?: boolean) => void
}

export const PairingSection = memo(function PairingSection({
  view, locale, live, locked, running, readSeq, toolsBelow, enableForm,
  otherRememberedGrant, otherMainName, otherReviews, intro, hasParallel,
  flashMissing, wrongLiveModel, unconfigured, reconnectWhileBusy, canParallelDispatch,
  down, showUsage, reasonInfo, stillAllowed, hostCanJump, acceptBlock,
  connectionTitle, bodyGuidance, showName, openSession, openSettings,
  onOpenMain, onDismissIntro, onJumpToHost, onSettingsFallback, onCloseAfterNav, onAnswerPair,
}: PairingSectionProps) {
  const reasonCode = normalizeReasonCode(view.reason ?? '')
  return (
    <Fragment>
      {otherRememberedGrant && (
        <div className="hb-other-session" data-hb="other-session" role="note">
          <span className="hb-other-session-text">
            {locale === 'en' ? (
              <>
                Main session{otherMainName && <> <strong className="hb-strong">{otherMainName}</strong> </>}
                {view.remember?.cleanupPending
                  ? ' has auto-connect disabled, with an old authorization record still pending cleanup.'
                  : view.remember?.unverified
                    ? ' has an unverified device grant and did not auto-connect.'
                    : otherReviews > 0
                      ? ` has ${otherReviews} ${otherReviews === 1 ? 'task' : 'tasks'} pending review. ${openSession ? 'Open it' : 'Switch to it in the DSH session list on the left'} and click "Bridge" to inspect.`
                      : ' is connected to the local bridge.'}
              </>
            ) : (
              <>
                主会话{otherMainName && <> <strong className="hb-strong">{otherMainName}</strong> </>}{view.remember?.cleanupPending
                  ? '的自动连接已停用，旧授权记录尚未清除。' : view.remember?.unverified ? '的本机授权尚未核实，这次没有自动连接。'
                  : otherReviews > 0
                    ? `现在有 ${otherReviews} 笔任务等你核实。${openSession ? '打开后' : '请在 DSH 左侧会话列表切回它后'}点「桥接」查看。`
                    : '已连接本机桥接。'}
              </>
            )}
          </span>
          {openSession && (
            <button type="button" className="hb-btn hb-btn--text" onClick={() => onOpenMain(otherRememberedGrant.sessionId)}>
              {t('打开主会话', 'Open main session', locale)}
            </button>
          )}
        </div>
      )}
      {intro && hasParallel && (
        <p className="hb-intro">
          <span className="hb-intro-text">{t('新功能：T3 可以同时派多笔，会自动新建工作会话。', 'New: T3 can dispatch tasks in parallel using dedicated work sessions.', locale)}</span>
          <button type="button" className="hb-btn hb-btn--text" onClick={() => onDismissIntro(true)}>{t('去设置', 'Settings', locale)}</button>
          <button type="button" className="hb-btn hb-btn--text" onClick={() => onDismissIntro(false)}>{t('知道了', 'Got it', locale)}</button>
        </p>
      )}
      {view.pending && (
        <PairPrompt key={`${view.pending.id}\u0000${view.pending.code}`} pending={view.pending} strict={live}
          connected={view.connected || connectedSessionProfiles(view).length > 0} block={acceptBlock} locked={locked} running={running} locale={locale} onAnswer={onAnswerPair} />
      )}
      {!live && isSimulated(view) && (
        <p className="hb-banner hb-banner--sim" role="note">
          <strong className="hb-strong">{t('模拟环境', 'Simulation', locale)}</strong>
          {t('：任务、用量与额度均为模拟数据。', ': tasks, usage, and quotas shown here are simulated.', locale)}
        </p>
      )}
      {flashMissing ? (
        <p className="hb-banner hb-tone--err" role="status">
          <strong className="hb-strong">{t('Smart Flash 未加载', 'Smart Flash not loaded', locale)}</strong>
          {t('：只能看状态，不能发单。启用 Smart Flash 插件后点 ↻ 刷新。', ': status is read-only and tasks cannot be dispatched. Enable the Smart Flash plugin and click ↻ to refresh.', locale)}
          {stillAllowed.length > 0 ? t(` 仍可${anyOf(stillAllowed)}。`, ` You can still ${joinAnyOf(stillAllowed, 'en')}.`, locale) : ''}
          {hostCanJump && (
            <>{' '}<button type="button" className="hb-jump" onClick={onJumpToHost}>{t('去诊断查看', 'View diagnostics', locale)}<span aria-hidden="true"> ↓</span></button></>
          )}
        </p>
      ) : wrongLiveModel ? (
        <p className="hb-banner hb-tone--warn">
          <strong className="hb-strong">{t('请先切换模型', 'Switch model first', locale)}</strong>
          {t(`：真实订阅桥接只服务「${LIVE_NAME}」，请在输入框旁的模型菜单切换。`, `: live subscription bridging only serves "${LIVE_NAME}" (Smart Subscription). Switch to it in the model menu by the message box.`, locale)}
          {stillAllowed.length > 0 ? t(` 仍可${anyOf(stillAllowed)}。`, ` You can still ${joinAnyOf(stillAllowed, 'en')}.`, locale) : ''}
        </p>
      ) : down?.kind === 'restricted' ? (
        <p className="hb-banner hb-tone--warn">{localize(WORK_ROUTES_RESTRICTED + '。', locale)}</p>
      ) : unconfigured ? (
        view.enabled ? (
          <p className="hb-banner hb-tone--muted">
            {t('还没接入订阅账号。请先到「设置 → 模型」添加订阅账号，完成后点 ↻ 刷新。', 'No subscription account configured yet. Add one in Settings → Models, then click ↻ to refresh.', locale)}
            {stillAllowed.length > 0 ? t(` 仍可${anyOf(stillAllowed)}。`, ` You can still ${joinAnyOf(stillAllowed, 'en')}.`, locale) : ''}
          </p>
        ) : (
          <div className="hb-unconfigured" data-hb="unconfigured">
            <p className="hb-text hb-unavailable">
              {t('还没接入订阅账号。请先到「设置 → 模型」添加订阅账号，完成后点 ↻ 刷新。', 'No subscription account configured yet. Add one in Settings → Models, then click ↻ to refresh.', locale)}
            </p>
            {openSettings && (
              <div className="hb-actions">
                <button type="button" className="hb-btn hb-btn--primary" onClick={() => {
                  void Promise.resolve(openSettings()).then(ok => {
                    if (ok) onCloseAfterNav()
                    else onSettingsFallback()
                  })
                }}>{t('去设置添加账号', 'Add account in Settings', locale)}</button>
              </div>
            )}
          </div>
        )
      ) : !view.available && !reconnectWhileBusy && !(view.busy && reasonCode === 'busy') ? (
        down?.kind === 'exhausted' ? (
          !showUsage ? (
            <p className={view.enabled ? 'hb-banner hb-tone--warn' : 'hb-text hb-unavailable'}>
              {t('订阅额度用完', 'Subscription quota exhausted', locale)}
              {down.back && (locale === 'en' ? ` (${localize(down.back, 'en')})` : `（${down.back}）`)}
              {t('，等恢复后再试，也可点 ↻ 刷新。', '. Wait for reset or click ↻ to refresh.', locale)}
              {stillAllowed.length > 0 ? t(` 仍可${anyOf(stillAllowed)}。`, ` You can still ${joinAnyOf(stillAllowed, 'en')}.`, locale) : ''}
            </p>
          ) : null
        ) : (
          <p className={view.enabled ? 'hb-banner hb-tone--err' : 'hb-text hb-unavailable'}>
            <strong className="hb-strong">{t('桥接不可用', 'Bridge unavailable', locale)}</strong>{t('：', ': ', locale)}
            {reasonInfo.text ? localize(reasonInfo.text, locale) : t('当前会话暂不支持桥接', 'This session does not support bridging right now', locale)}{t('。', '.', locale)}
            {reasonInfo.next ? t(`下一步：${reasonInfo.next}`, ` Next: ${localize(reasonInfo.next, 'en')}`, locale) : ''}
            {stillAllowed.length > 0 ? t(` 仍可${anyOf(stillAllowed)}。`, ` You can still ${joinAnyOf(stillAllowed, 'en')}.`, locale) : ''}
            {reasonInfo.rawCode && <span className="hb-dim hb-mono">{locale === 'en' ? ` (${reasonInfo.rawCode})` : `（${reasonInfo.rawCode}）`}</span>}
            {hostCanJump && (
              <>{' '}<button type="button" className="hb-jump" onClick={onJumpToHost}>{t('去诊断查看', 'View diagnostics', locale)}<span aria-hidden="true"> ↓</span></button></>
            )}
          </p>
        )
      ) : null}
      {view.busy && (
        view.enabled && canParallelDispatch ? (
          <p className="hb-banner hb-tone--info">
            <strong className="hb-strong">{t('主会话忙碌', 'Main session busy', locale)}</strong>
            {t('：T3 可另开工作会话派新任务。', '. T3 can start new tasks in separate work sessions.', locale)}
          </p>
        ) : (
          <p className="hb-banner hb-tone--warn">
            <strong className="hb-strong">{t('会话忙碌', 'Session busy', locale)}</strong>
            {view.enabled
              ? t('：可以配对、查看或在 DSH 取消已有任务；空闲后才能发送新任务。', ': you can still pair, inspect, or cancel running tasks in DSH; new tasks wait until idle.', locale)
              : toolsBelow ? t('：可以先授权工具；空闲后才能发送新任务。', ': you can give a tool access now; new tasks wait until idle.', locale)
              : t('：会话空闲后才能启用桥接。', ': wait until the session is idle to enable the bridge.', locale)}
          </p>
        )
      )}

      {view.enabled ? (
        (bodyGuidance !== null || showName) && (
          <Section title={connectionTitle} className="hb-connection-section">
            {bodyGuidance}
            {showName && <ConnectionName key={view.alias} name={view.alias} resetKey={readSeq} locale={locale} />}
          </Section>
        )
      ) : toolsBelow ? null : enableForm}
    </Fragment>
  )
})
