import { useCallback, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore, type KeyboardEvent } from 'react'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type {} from '@deepseek-ai/dsh-api-session-controller/client'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import type {} from '@deepseek-ai/dsh-client-ui-slots/client'
import { BridgePanel, ReadDiscardedError, UNCONFIRMED, bridgeStatusSummary, describeError, notSaved, parallelChoices, parallelLabel, parallelNow, parallelUpTo, taskLoad, type BridgeView, type PanelAction, type SubagentSummary } from './BridgePanel.tsx'
import { createDshClientCaps, type ClientCapsContext, type DshClientCaps } from './dsh-client-caps.ts'
import { getUiLocale, localize, setHostUiLocale, subscribeUiLocale, t, toggleUiLocale, type UiLocale } from './i18n.ts'
import { ACTIVE_STATES, connectedSessionProfiles, endedLink, hasSessionProfiles, isSessionName } from './panel-jobs.ts'
import {
  DEVICE_DIR_LINK_TEXT, DEVICE_UNREADABLE_TEXT, INVALID_FOLDERS_TEXT, STALE_REMEMBER_TEXT, STALE_REVIEW_TEXT,
} from './panel-errors.ts'
import { bridgePackage, parseView, request } from './remote.ts'

/** Stylesheet text, injected by the build (esbuild `define`). */
declare const __BRIDGE_CSS__: string

export const name = bridgePackage + '/client'
export const inject = ['slots', 'remote', 'sessions']

/** Refresh pairing, connection expiry and recent jobs while the panel is visible. */
export const BRIDGE_POLL_MS = 2000
/** Leading+trailing throttle for DSH session catalog notifications while the panel is open. */
const SESSION_TICK_THROTTLE_MS = 250

type Channel = (action: PanelAction, stillWanted?: () => boolean, signal?: AbortSignal) => Promise<BridgeView>
type ParallelSave = { action: Extract<PanelAction, { kind: 'parallel' }>; reply: Promise<BridgeView> }
/** Shows another session in DSH (the work sessions the bridge opened); false when DSH offers no way to. */
type OpenSession = (sessionId: string) => boolean
type OpenSettings = () => boolean | Promise<boolean>
type SessionTitleLookup = (sessionId: string) => string | undefined
type SubagentLookup = (sessionId: string) => SubagentSummary | undefined
type SessionsSubscribe = (listener: () => void) => () => void
const noSessionUpdates: SessionsSubscribe = () => () => {}
type ActiveDock = { sessionId: string; reopen: () => void; toggle: () => void }
type SettingsHub = {
  caps: DshClientCaps
  currentDock: () => ActiveDock | undefined
  subscribe: (listener: () => void) => () => void
  registerDock: (sessionId: string, reopen: () => void, toggle: () => void) => () => void
  call: (sessionId: string, action: PanelAction, stillWanted?: () => boolean, signal?: AbortSignal) => Promise<BridgeView>
  saves: Map<string, ParallelSave>
}
type Seat = {
  caps: DshClientCaps
  sessionId: string; readOnly: boolean; channel: Channel
  openSession?: OpenSession; openSettings?: OpenSettings
  sessionTitle?: SessionTitleLookup; subagentsOf?: SubagentLookup; subscribeSessions?: SessionsSubscribe
  registerDock?: SettingsHub['registerDock']
}

/** Mostly seen while the plugin is being replaced or reloaded, so nobody is sent to look for a switch. */
const NOT_RUNNING = '桥接插件没在运行，可能正在重新加载，请稍后再试。'
/** Host refusals (desktop controller), in words with clear next steps. */
const HOST_ERRORS = new Map([
  ['REVIEW_NOT_READY', '任务还在跑，等它停下再点。'],
  ['ALREADY_REVIEWED', '这笔早就解除了，不用再点。'],
  ['STALE_PAIR', '这个配对请求已失效。要连接请让工具重新发起配对。'],
  ['PAIR_EXPIRED', '授权已失效或到期。请复制连接名让工具重新配对，并用原任务号查状态。'],
  ['UNPAIRED', '当前未配对。请复制连接名发给工具，工具给出 6 位数字后由你本人输入。'],
  ['READ_ONLY', '当前连接权限为「只能查看」。如需发送，请断开后重新配对并勾选发送权限。'],
  ['ACTION_NOT_ALLOWED', '当前权限不允许此操作。请核对发送权限与会话限制后再试。'],
  ['SESSION_BUSY', '会话正忙，请等当前回合空闲后再试。'],
  ['JOURNAL_BUSY', '任务记录正忙，请等一两秒再试。'],
  ['SESSION_NOT_READY', '当前会话暂不能使用桥接，请核对模型和会话权限。'],
  ['SESSION_MUST_RECONCILE', '上次任务结果未确认。请先在 DSH 核对输出并解除会话暂停，不要重发。'],
  ['NOT_ENABLED', '桥接尚未启用，请先在桥接面板里启用。'],
  ['ALREADY_ENABLED', '桥接已经启用，请刷新状态。'],
  ['INVALID_ALIAS', '别名无效，请换一个普通名称。'],
  ['FLASH_UNAVAILABLE', 'Smart Flash 未加载，当前无法执行真实任务；宿主只读诊断仍可用。'],
  ['SUBSCRIPTION_UNAVAILABLE', 'Smart Flash 订阅服务未加载，请先启用 Smart Flash 插件后再刷新。'],
  ['CAPABILITY_UNAVAILABLE', '宿主缺少所需能力，请查看宿主诊断并启用对应插件后刷新。'],
  ['HOST_NOT_LOADED', NOT_RUNNING],
  ['CLOSED', NOT_RUNNING],
  // Only the panel's own two switches are answered through this table.
  ['PARALLEL_OFF', '这个会话没有记住本机，这个开关用不了。'],
  ['WORKER_UNAVAILABLE', 'DSH 没能新建工作会话，这笔没有发出。'],
  ['INVALID_PARALLEL', '上限无效，请从列表里重新选一个。'],
  ['INVALID_FOLDERS', `${INVALID_FOLDERS_TEXT}。`],
  ['STALE_REVIEW', `${STALE_REVIEW_TEXT}。`],
  ['STALE_REMEMBER_VIEW', `${STALE_REMEMBER_TEXT}。`],
  ['DEVICE_RECORD_UNREADABLE', `${DEVICE_UNREADABLE_TEXT}。`],
  ['DEVICE_DIR_LINK', `${DEVICE_DIR_LINK_TEXT}。`],
])
const ABORTED_ERROR = `${UNCONFIRMED}。`
/** DSH turns the request away before the plugin's method runs: the plugin was switched off or is being reloaded. */
const HOST_GONE: ReadonlySet<unknown> = new Set([
  'gateway/service-unavailable', 'gateway/method-unavailable', 'gateway/definition-unavailable', 'gateway/invocation-unavailable',
])

function explain(error: unknown): string {
  const isObject = error !== null && typeof error === 'object'
  const code = isObject ? (error as { code?: unknown }).code : undefined
  if (code === 'harness-bridge/local-owner-required' || code === 'remote-access/denied') {
    return '仅本机 DSH 所有者经本地连接可以控制桥接。请在本机 DSH Desktop 窗口中操作。'
  }
  if (code === 'gateway/input-invalid') {
    return '面板和宿主版本对不上，这项操作没执行。请刷新窗口或重启后再试。'
  }
  if (code === 'harness-bridge/session-unavailable') return '当前会话未在宿主中打开，请回到会话后重试。'
  if (code === 'harness-bridge/invalid-view') return '宿主没有返回本会话的有效状态，请稍后重试。'
  if (code === 'harness-bridge/not-loaded') return NOT_RUNNING
  if (code === 'gateway/cancelled' || code === 'gateway/peer-disposed' || (isObject && (error as { name?: unknown }).name === 'AbortError')) {
    return ABORTED_ERROR
  }
  const message = error instanceof Error ? error.message.trim() : ''
  const known = HOST_ERRORS.get(message)
  if (known !== undefined) return known
  if (message.includes('local DSH connection')) {
    return '桥接仅限本机 DSH 连接，远程浏览器或共享视图不可用。请回到本机 DSH Desktop 操作。'
  }
  if (message.includes('remote is not mounted') || HOST_GONE.has(code)) return NOT_RUNNING
  // remote.ts refusing a malformed panel request (the views it refuses carry a code, above).
  if (message.startsWith('Harness Bridge requires')) return '桥接请求格式无效，宿主未执行任何操作。请刷新状态后重试。'
  // DSH's client could not send the request or lost the answer (host restarting, plugin reloading); it does not say which.
  if (/^client api:|\bwas aborted\b/i.test(message)) return ABORTED_ERROR
  return `${message === '' ? '操作未完成' : describeError(message)}。`
}

const READ_WAIT_MS = 15_000
const SLOW_READ = '等了 15 秒还没收到 DSH 的答复，请稍后重试。'
/** A read leaves nothing to check afterwards, unlike a change whose answer got lost. */
const LOST_READ = '没收到 DSH 的答复，请稍后重试。'

// One read per visible surface. After 15 s, release the button but keep an
// already-sent answer eligible until superseded. Polling never retries a slow read.
function useStatusRead() {
  const pending = useRef<{ reply: Promise<BridgeView>; overdue: boolean; cancel: () => void } | null>(null)
  const discard = useCallback(() => {
    const current = pending.current
    pending.current = null
    current?.cancel()
  }, [])
  useEffect(() => discard, [discard])
  const start = useCallback((
    fetchView: (stillWanted: () => boolean, signal: AbortSignal) => Promise<BridgeView>,
    accept: (view: BridgeView) => void, fail: (message: string) => void,
  ) => {
    if (pending.current && !pending.current.overdue) return pending.current.reply
    const previous = pending.current
    pending.current = null
    previous?.cancel()
    const controller = new AbortController()
    const { promise: reply, resolve, reject } = Promise.withResolvers<BridgeView>()
    const attempt = {
      reply, overdue: false,
      cancel() { clearTimeout(timer); controller.abort(); reject(new ReadDiscardedError()) },
    }
    pending.current = attempt
    const timer = setTimeout(() => {
      attempt.overdue = true
      fail(SLOW_READ)
      reject(new Error(SLOW_READ))
    }, READ_WAIT_MS)
    const wanted = () => pending.current === attempt && !attempt.overdue
    void fetchView(wanted, controller.signal).then(next => {
      if (pending.current !== attempt) return
      clearTimeout(timer)
      pending.current = null
      accept(next)
      resolve(next)
    }, error => {
      if (!wanted()) return
      clearTimeout(timer)
      pending.current = null
      const said = explain(error), message = said === ABORTED_ERROR ? LOST_READ : said
      fail(message)
      reject(new Error(message))
    })
    return reply
  }, [])
  return { pending, start, discard }
}

/** The owner's own lasting choice for this session; unlike a connection it does not come and go. */
function rememberedOf(view: BridgeView | undefined): boolean {
  return view?.enabled === true && view.remembered === true
}

/** Whether a named tool is connected while the manual/T3 bridge itself is idle (no alerts or active tasks). */
function hasIdleLinkedProfile(view: BridgeView | undefined): boolean {
  if (view === undefined || view.connected || view.remembered === true || connectedSessionProfiles(view).length === 0) return false
  if (view.jobs.some(j => (j.profile === undefined && ACTIVE_STATES.has(j.state)) || (j.state === 'uncertain' && j.needsReview === true))) return false
  const reason = endedLink(view)?.reason
  return reason !== 'expired' && reason !== 'link-lost'
}

/**
 * The trigger's words. Nothing is refreshed while the dialog is closed, and a failed refresh
 * leaves only the last confirmed state: neither is ever presented as a live connection.
 */
function label(view: BridgeView | undefined, failed: boolean, open: boolean, locale: UiLocale): string {
  if (!open) return rememberedOf(view) ? t('桥接 · 已记住本机', 'Bridge · Remembered', locale) : t('桥接', 'Bridge', locale)
  if (view === undefined) return failed ? t('桥接 · 不可用', 'Bridge · Unavailable', locale) : t('桥接', 'Bridge', locale)
  if (failed) return t('桥接 · 状态未确认', 'Bridge · Unconfirmed', locale)
  if (view.pending !== undefined) return t('桥接 · 待确认配对', 'Bridge · Pair pending', locale)
  const linked = hasIdleLinkedProfile(view)
  if (!view.enabled && !linked) return t('桥接', 'Bridge', locale)
  if (view.connected || linked) return t('桥接 · 已连接', 'Bridge · Connected', locale)
  return view.remembered === true ? t('桥接 · 已记住本机', 'Bridge · Remembered', locale) : t('桥接 · 等待配对', 'Bridge · Awaiting pair', locale)
}

function triggerClass(view: BridgeView | undefined, failed: boolean, open: boolean): string {
  const parts = ['hb-open']
  const linked = hasIdleLinkedProfile(view)
  // The green dot means a live client is connected right now; the view is only fresh while the panel is open.
  if (open && !failed && view?.simulation === false && (view.connected === true || linked)) parts.push('hb-open--live')
  if (!open) {
    if (rememberedOf(view)) parts.push('hb-open--connected')
  } else if (failed) {
    parts.push('hb-open--err')
  } else if (view?.pending !== undefined) {
    parts.push('hb-open--pending')
  } else if (linked || (view?.enabled && (view.connected || view.remembered === true))) {
    parts.push('hb-open--connected')
  }
  return parts.join(' ')
}

/**
 * What the visible label leaves out, each said once: screen readers hear the label and these,
 * never a phrase twice.
 */
/** Hover text: what the button is for, then the state the label shows (or how to find out). */
function triggerTitle(text: string, locale: UiLocale): string {
  const prefix = t('桥接 · ', 'Bridge · ', locale)
  const state = text.startsWith(prefix) ? text.slice(prefix.length) : t('点开查看或启用', 'Click to view or enable', locale)
  return t('任务桥接：让外部工具往这个会话派活 · ', 'Task Bridge: let external tools send tasks to this session · ', locale) + state
}

function triggerExtras(view: BridgeView | undefined, text: string, locale: UiLocale): string[] {
  const real = view?.simulation === false
  const remembered = rememberedOf(view)
  const remWord = t('已记住本机', 'Remembered', locale)
  return [
    remembered && !text.includes(remWord) ? remWord : '',
    real || remembered ? t('仅当前会话', 'This session only', locale) : '',
  ].filter(part => part !== '')
}

// jsdom and older WebViews lack the modal API; fall back to the open attribute.
function showDialog(dialog: HTMLDialogElement): void {
  if (dialog.hasAttribute('open')) return
  if (typeof dialog.showModal === 'function') dialog.showModal()
  else dialog.setAttribute('open', '')
}

function hideDialog(dialog: HTMLDialogElement): void {
  if (!dialog.hasAttribute('open')) return
  if (typeof dialog.close === 'function') dialog.close()
  else dialog.removeAttribute('open')
}

function SessionDock({
  sessionId, channel, openSession, openSettings, sessionTitle, subagentsOf, subscribeSessions, registerDock, caps,
}: Omit<Seat, 'readOnly'>) {
  const locale = useSyncExternalStore(subscribeUiLocale, getUiLocale, getUiLocale)
  const pending = useSyncExternalStore(caps.subscribeSessionStatus,
    () => caps.readNativePendingInteraction(sessionId) !== undefined, () => false)
  const [open, setOpen] = useState(false)
  const [view, setView] = useState<BridgeView>()
  const [error, setError] = useState('')
  const [sessionTick, setSessionTick] = useState(0)
  const liveSubagentsOf = useMemo<SubagentLookup | undefined>(() => {
    if (!subagentsOf) return undefined
    // Incorporate the throttled session catalog tick so memoized JobsSection refreshes subagent badges immediately.
    void sessionTick
    return (id: string) => subagentsOf(id)
  }, [subagentsOf, sessionTick])
  const dialog = useRef<HTMLDialogElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const pointerDownInside = useRef(false)
  const composing = useRef(false)
  // The field the composition began in. One that has unmounted (a pairing prompt that timed
  // out mid-composition) or lost focus never sends compositionend, so it no longer holds Esc.
  const composingIn = useRef<EventTarget | null>(null)
  const wasOpen = useRef(false)
  // The slot may hand over a fresh channel on every render; the session is fixed by the key.
  const link = useRef(channel)
  const live = useRef(false)
  const opened = useRef(false)
  const revision = useRef(0)
  const acting = useRef(false)
  const { pending: reading, start, discard } = useStatusRead()

  useEffect(() => { link.current = channel }, [channel])
  useEffect(() => {
    live.current = true
    const element = dialog.current
    return () => {
      // Unmounted (session switched, slot withdrawn, plugin unloaded): drop late
      // replies, stop refreshing and never leave a modal behind.
      live.current = false
      revision.current++
      if (element !== null) hideDialog(element)
    }
  }, [])

  const read = useCallback(async (force = false): Promise<BridgeView> => {
    if (!live.current || !opened.current || document.visibilityState === 'hidden' || acting.current) {
      throw new Error('面板可见且没有其他操作时才能刷新。')
    }
    if (force) discard()
    const action: PanelAction = force ? { kind: 'read', refresh: true } : { kind: 'read' }
    return start(async (wanted, signal) => link.current(action, wanted, signal), next => {
      setView(next)
      setError('')
    }, setError)
  }, [discard, start])

  const refresh = useCallback(() => {
    if (acting.current || reading.current !== null || document.visibilityState === 'hidden') return
    // Both button reads and polls publish failure in read().
    void read().catch(() => {})
  }, [read])

  const send = useCallback(async (action: PanelAction): Promise<BridgeView> => {
    if (acting.current) throw new Error('另一个操作正在进行。')
    if (action.kind === 'read') return read(action.refresh === true)
    acting.current = true
    const ticket = ++revision.current
    // The old snapshot can no longer update this view. Do not let a stalled
    // response prevent observing cancellation or revocation after this action.
    discard()
    try {
      const next = await link.current(action)
      if (live.current && revision.current === ticket) {
        setView(next)
        setError('')
      } else if (live.current && !opened.current && !rememberedOf(next) &&
        (action.kind === 'forgetDevice' || action.kind === 'disable' || action.kind === 'disconnect')) {
        // The closed trigger only advertises the lasting grant. A confirmed
        // revocation can retire that badge, never repopulate a reopened dialog.
        setView(undefined)
      }
      return next
    } catch (cause) {
      throw new Error(explain(cause))
    } finally {
      acting.current = false
      // Reopening during a write defers the new read until that write settles.
      // Even a failed action must leave the new panel usable. Never replay it.
      if (live.current && opened.current && revision.current !== ticket) refresh()
    }
  }, [discard, read, refresh])

  // Not through `send`: looking for tools neither blocks an action nor touches the view.
  const scanClients = useCallback(async () => (await link.current({ kind: 'client-scan' })).installedClients, [])

  const restoreFocusOnClose = useRef(true)
  const close = useCallback((restoreFocus?: boolean | unknown) => {
    restoreFocusOnClose.current = restoreFocus !== false
    opened.current = false
    // Replies belong to this opening. Closing does not cancel a submitted action.
    revision.current++
    discard()
    composing.current = false
    composingIn.current = null
    setOpen(false)
  }, [discard])

  function endComposition() {
    composing.current = false
    composingIn.current = null
  }

  function stillComposing(): boolean {
    const field = composingIn.current
    if (composing.current && field instanceof Node && !field.isConnected) endComposition()
    return composing.current
  }

  const reopen = useCallback(() => {
    revision.current++
    discard()
    opened.current = true
    // Every opening starts from the host's current state: a pairing prompt, a
    // connection or an expiry seen before the panel was closed is never shown again.
    setView(undefined)
    setError('')
    setOpen(true)
    refresh()
  }, [discard, refresh])

  useEffect(() => registerDock?.(sessionId, reopen, () => opened.current ? close() : reopen()),
    [registerDock, sessionId, reopen, close])

  // Job ticks also refresh titles. Without a job list consumer, only a missing
  // worker or grant label needs the catalog (including the Manage connection page).
  const worker = view?.enabled ? undefined : view?.workerOf
  const grant = view?.remember?.grant
  const watchJobs = open && !worker && !!subagentsOf && !!view?.jobs.some(job => ACTIVE_STATES.has(job.state))
  const labelFromHost = worker ? worker.mainTitle : grant?.sessionLabel
  const titleId = open && subscribeSessions && sessionTitle && !isSessionName(labelFromHost?.trim())
    ? worker?.mainSessionId ?? grant?.sessionId : undefined
  const catalogTitle = useSyncExternalStore(!watchJobs && titleId && subscribeSessions ? subscribeSessions : noSessionUpdates,
    () => titleId && sessionTitle?.(titleId), () => undefined)
  // The footer and narrow Manage page are memoized. Pass a new lookup when the title changes.
  const liveSessionTitle = useCallback((id: string) => id === titleId ? catalogTitle : sessionTitle?.(id),
    [titleId, catalogTitle, sessionTitle])

  useEffect(() => {
    if (!watchJobs || !subscribeSessions) return
    let timer: ReturnType<typeof setTimeout> | undefined
    let pending = false
    const onChange = () => {
      if (timer === undefined) {
        setSessionTick(t => t + 1)
        timer = setTimeout(() => {
          timer = undefined
          if (pending) {
            pending = false
            setSessionTick(t => t + 1)
          }
        }, SESSION_TICK_THROTTLE_MS)
      } else {
        pending = true
      }
    }
    const unsubscribe = subscribeSessions(onChange)
    return () => {
      unsubscribe()
      if (timer !== undefined) clearTimeout(timer)
    }
  }, [watchJobs, subscribeSessions])

  useEffect(() => {
    if (!open) return
    const visible = () => {
      if (document.visibilityState === 'hidden' || acting.current) return
      // Drop any slow read started before switching away so returning to this
      // session (including a disabled one without polling) always fetches fresh state.
      discard()
      refresh()
    }
    document.addEventListener('visibilitychange', visible)
    return () => document.removeEventListener('visibilitychange', visible)
  }, [open, discard, refresh])

  const polling = open && view !== undefined && (view.enabled || hasSessionProfiles(view)
    || view.jobs.some(job => ACTIVE_STATES.has(job.state)))
  useEffect(() => {
    if (!polling) return
    const timer = setInterval(refresh, BRIDGE_POLL_MS)
    return () => clearInterval(timer)
  }, [polling, refresh])

  useEffect(() => {
    const element = dialog.current
    if (element === null) return
    if (open) {
      wasOpen.current = true
      showDialog(element)
    } else {
      hideDialog(element)
      if (wasOpen.current) {
        wasOpen.current = false
        if (restoreFocusOnClose.current) trigger.current?.focus()
        restoreFocusOnClose.current = true
      }
    }
  }, [open])

  // Panel-level focusout fallback: if an unmounted control drops focus to <body> while open, return it to .hb-panel.
  useEffect(() => {
    const element = dialog.current
    if (!open || element === null) return
    const doc = element.ownerDocument
    const onFocusOut = (e: FocusEvent) => {
      if (e.relatedTarget !== null) return
      queueMicrotask(() => {
        if (!opened.current || !element.isConnected) return
        const active = doc.activeElement
        if (active === null || active === doc.body || active === doc.documentElement) {
          const panel = element.querySelector<HTMLElement>('.hb-panel')
          ;(panel ?? element).focus({ preventScroll: true })
        }
      })
    }
    element.addEventListener('focusout', onFocusOut)
    return () => element.removeEventListener('focusout', onFocusOut)
  }, [open])

  // The loading frame disappears after the read. Land inside the panel's
  // keyboard scope, not just on the outer dialog. Leave any focused control alone.
  const loaded = view !== undefined
  useEffect(() => {
    const element = dialog.current
    if (!open || element === null) return
    const active = document.activeElement
    if (!active || active === element || !element.contains(active)) {
      const panel = element.querySelector<HTMLElement>('.hb-panel')
      ;(panel ?? element).focus({ preventScroll: true })
    }
  }, [open, loaded])

  function onDialogKeyDown(e: KeyboardEvent<HTMLDialogElement>) {
    if (e.defaultPrevented || stillComposing() || e.nativeEvent.isComposing || e.key === 'Process' || e.keyCode === 229) return
    if (e.key === 'Escape') {
      e.preventDefault()
      e.stopPropagation()
      // Holding Esc after a nested control consumes the first key must not
      // dismiss the panel as if the user had pressed Esc again.
      if (!e.repeat) close()
      return
    }
    // Shift+R refreshes in place from any non-editable control inside the panel without moving focus.
    const target = e.target
    const editable = target instanceof HTMLElement && (
      target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT' || target.isContentEditable
    )
    if ((e.key === 'R' || e.key === 'r') && e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey && !editable) {
      e.preventDefault()
      e.stopPropagation()
      if (!e.repeat) e.currentTarget.querySelector<HTMLButtonElement>('.hb-refresh')?.click()
    }
  }

  // The real bridge (not the simulation) is marked on the trigger as well as in the panel.
  const failed = error !== ''
  const baseWord = t('桥接', 'Bridge', locale)
  const state = label(view, failed, open, locale)
  const text = pending ? state + ' · ' + localize('当前会话正在等待你回应', locale) : state
  const textTail = text.startsWith(baseWord) ? text.slice(baseWord.length) : ''
  const extras = triggerExtras(view, text, locale)
  return <div className="hb-dock" data-session={sessionId}>
    <button ref={trigger} type="button" className={triggerClass(view, failed, open)} data-hb="trigger" aria-haspopup="dialog" aria-expanded={open}
      data-hb-interaction={pending || undefined} onClick={reopen}>
      {/* The tooltip sits on the label, not the button, so it never repeats the button's name. The icon
          carries it too: when DSH folds the composer row to icons, only the icon and state dot remain. */}
      <span className="hb-open-icon" aria-hidden="true" title={triggerTitle(text, locale)}>
        <svg width="16" height="16" viewBox="0 0 16 16" focusable="false">
          <path d="M2.75 5.25h10.5M10.5 2.5l2.75 2.75L10.5 8M13.25 10.75H2.75M5.5 8l-2.75 2.75L5.5 13.5" fill="none"
            stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </span>
      <span className="hb-open-text" title={triggerTitle(text, locale)}>{baseWord}<span className="hb-sr-only">{textTail}</span></span>
      {extras.length > 0 && <span className="hb-sr-only">{locale === 'en' ? ` (${extras.join(', ')})` : `（${extras.join('，')}）`}</span>}
    </button>
    <dialog ref={dialog} className="hb-modal" data-shortcut-modal="harness-bridge"
      role={open ? 'dialog' : undefined}
      aria-modal={open ? 'true' : undefined}
      aria-label={t('Harness Bridge · 当前会话', 'Harness Bridge · This session', locale)} tabIndex={-1}
      onMouseDown={e => { pointerDownInside.current = e.target !== e.currentTarget }}
      onClick={e => {
        const wasInside = pointerDownInside.current
        pointerDownInside.current = false
        if (e.target !== e.currentTarget || wasInside || stillComposing()) return
        const rect = e.currentTarget.getBoundingClientRect()
        const hasRect = rect.width > 0 && rect.height > 0
        const insideRect = hasRect && (e.clientX !== 0 || e.clientY !== 0)
          && e.clientX >= rect.left && e.clientX <= rect.right
          && e.clientY >= rect.top && e.clientY <= rect.bottom
        if (!insideRect) close()
      }}
      onCompositionStart={e => {
        composing.current = true
        composingIn.current = e.target
      }}
      onCompositionEnd={endComposition}
      onBlur={e => { if (e.target === composingIn.current) endComposition() }}
      onKeyDown={onDialogKeyDown}
      onClose={close}
      onCancel={e => {
        if (stillComposing()) {
          e.preventDefault()
          return
        }
        close()
      }}>
      {open && (view === undefined
        ? <LoadingFrame failed={failed} error={error} retry={read} close={close}/>
        : <BridgePanel view={view} send={send} scanClients={scanClients} close={close} refreshError={failed ? error : undefined}
            connectorCliPath={view.connectorCliPath} connectorNodePath={view.connectorNodePath}
            openSession={openSession} openSettings={openSettings}
            sessionTitle={liveSessionTitle} subagentsOf={liveSubagentsOf}/>)}
    </dialog>
  </div>
}

/**
 * Reading or failing to read: the same frame as the panel, so 关闭 is in the header and at the
 * bottom whatever the state, and nothing scrolls it away.
 */
function LoadingFrame({ failed, error, retry, close }: { failed: boolean; error: string; retry: () => Promise<BridgeView>; close: () => void }) {
  const locale = useSyncExternalStore(subscribeUiLocale, getUiLocale, getUiLocale)
  const titleId = useId()
  const [retrying, setRetrying] = useState(false)
  const showError = failed && !retrying
  const retryRead = async () => {
    if (!showError) return
    setRetrying(true)
    try { await retry() } catch { /* read() owns the visible error */ }
    finally { setRetrying(false) }
  }
  // `hb-frame`, not `hb-panel`: no session panel exists until a view of this session arrived.
  return <section className="hb-frame" lang={locale === 'en' ? 'en' : 'zh-CN'} aria-labelledby={titleId} aria-busy={!showError}>
    <header className="hb-header">
      <div className="hb-heading">
        <h2 className="hb-title" id={titleId}>{t('任务桥接', 'Task Bridge', locale)}</h2>
        <p className="hb-status">
          <span role="status" className={showError ? 'hb-chip hb-tone--err' : 'hb-chip hb-tone--muted'}>
            {showError ? t('读取失败', 'Read failed', locale) : retrying ? t('重试中', 'Retrying', locale) : t('正在读取', 'Loading', locale)}
          </span>
          <span className="hb-status-meta">{t('仅作用于当前会话', 'This session only', locale)}</span>
        </p>
      </div>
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
        <button type="button" className="hb-btn hb-close" aria-label={t('关闭面板', 'Close panel', locale)} onClick={close}>{t('关闭', 'Close', locale)}</button>
      </div>
    </header>
    {showError && <div className="hb-flash"><p role="alert" className="hb-notice hb-tone--err">{localize(error, locale)}</p></div>}
    <div className="hb-body">
      <div className="hb-loading">
        <p className="hb-loading-title">
          {showError
            ? t('暂时无法读取当前会话的桥接状态。', 'Unable to read bridge status for this session right now.', locale)
            : t('正在读取当前会话的桥接状态…', 'Reading bridge status for this session…', locale)}
        </p>
        {failed && <div className="hb-loading-actions">
          <button type="button" className="hb-btn hb-btn--primary" aria-disabled={retrying || undefined} onClick={retryRead}>
            {retrying ? t('重试中…', 'Retrying…', locale) : t('重试', 'Retry', locale)}
          </button>
        </div>}
      </div>
    </div>
    <footer className="hb-footer">
      <button type="button" className="hb-btn hb-footer-close" onClick={close}>{t('关闭', 'Close', locale)}</button>
    </footer>
  </section>
}

function Dock({ readOnly, ...seat }: Seat) {
  // Subagent sessions are driven by their parent; the bridge never reaches past the open session.
  if (readOnly) return null
  // A new session is a new dock: no view, dialog or timer carries across sessions.
  return <SessionDock key={seat.sessionId} {...seat}/>
}

function settingsStatusOf(view: BridgeView): { label: string; tone: 'ok' | 'warn' | 'err' | 'muted' } {
  const s = bridgeStatusSummary(view)
  return { label: s.label, tone: s.tone === 'info' ? 'ok' : s.tone }
}

function BridgeInfo({ hub, close }: { hub?: SettingsHub; close?: () => void }) {
  const [dock, setDock] = useState<ActiveDock | undefined>(() => hub?.currentDock())
  useEffect(() => {
    if (!hub) return
    const sync = () => setDock(hub.currentDock())
    sync()
    return hub.subscribe(sync)
  }, [hub])
  // Switching sessions replaces the controls before the new read starts.
  return <SessionSettings key={dock?.sessionId} hub={hub} dock={dock} close={close} />
}

type SettingsFeedback = {
  tone: 'ok' | 'err'
  text: string
  en?: string
  saved?: ParallelSave['action']
  at: number
}

function parallelMatches(view: BridgeView, action: ParallelSave['action']): boolean {
  return !!view.parallel && view.parallel.enabled === action.enabled &&
    (!action.enabled || view.parallel.max === action.max)
}

function SessionSettings({ hub, dock, close }: { hub?: SettingsHub; dock?: ActiveDock; close?: () => void }) {
  const locale = useSyncExternalStore(subscribeUiLocale, getUiLocale, getUiLocale)
  const [pluginUpdating, setPluginUpdating] = useState(false)
  useEffect(() => {
    if (!dock) return hub?.caps.observePluginUpdating(bridgePackage, setPluginUpdating)
  }, [hub, dock])
  const maxId = useId()
  const [view, setView] = useState<BridgeView | null>(null)
  const [loading, setLoading] = useState(false)
  const [hostError, setHostError] = useState('')
  const [saving, setSaving] = useState<ParallelSave['action'] | null>(null)
  const [feedback, setFeedback] = useState<SettingsFeedback | null>(null)
  const { start, discard } = useStatusRead()
  const mounted = useRef(false)
  const noticeSeq = useRef(0)
  const load = useCallback(() => {
    if (!hub || !dock) return
    const readAt = ++noticeSeq.current
    setLoading(true)
    setHostError('')
    void start((wanted, signal) => hub.call(dock.sessionId, { kind: 'read' }, wanted, signal), next => {
      setView(next)
      setHostError('')
      setLoading(false)
      // Drop stale save notices that no longer match the refreshed state; keep a still-accurate save ok or a notice that landed after this read began.
      setFeedback(prev => prev && (prev.at > readAt || (prev.tone === 'ok' && !!prev.saved && parallelMatches(next, prev.saved))) ? prev : null)
    }, message => {
      // Keep any loaded card and in-flight save visible; only a failed first load falls back to the retry view.
      setHostError(message)
      setLoading(false)
    }).catch(() => { /* start reports failures only to the active view */ })
  }, [hub, dock, start])

  // Settings can be closed mid-save. The plugin owns the one pending write
  // per session; a reopened card observes its result instead of submitting it again.
  const follow = useCallback(async ({ action, reply }: ParallelSave) => {
    setSaving(action)
    setFeedback(null)
    try {
      const updated = await reply
      if (!mounted.current) return
      discard()
      setLoading(false)
      setHostError('')
      setView(updated)
      if (!parallelMatches(updated, action)) {
        setFeedback({
          tone: 'err',
          text: notSaved('DSH 没有确认这次改动'),
          en: 'Not saved: DSH did not confirm this change.',
          at: ++noticeSeq.current,
        })
        return
      }
      setFeedback({
        tone: 'ok',
        text: !action.enabled ? '已关闭同时派多笔。在跑的会做完，不再新建会话。'
          : `已保存：${parallelUpTo(action.max)}。`,
        en: !action.enabled ? 'Parallel dispatch turned off. Running tasks will finish; no new work sessions will open.'
          : `Saved: ${localize(parallelUpTo(action.max), 'en')}.`,
        saved: action,
        at: ++noticeSeq.current,
      })
    } catch (cause) {
      if (mounted.current) setFeedback({ tone: 'err', text: notSaved(describeError(explain(cause))), at: ++noticeSeq.current })
    } finally {
      if (mounted.current) setSaving(null)
    }
  }, [discard])

  useEffect(() => {
    mounted.current = true
    const save = dock && hub?.saves.get(dock.sessionId)
    if (save) void follow(save)
    load()
    return () => { mounted.current = false; discard() }
  }, [dock, hub, load, follow, discard])

  function changeParallel(next: { enabled: boolean; max: number }) {
    if (!hub || !dock || hub.currentDock() !== dock || view?.sessionId !== dock.sessionId ||
      !view.parallel || saving !== null || hub.saves.has(dock.sessionId)) return
    discard()
    setLoading(false)
    setHostError('')
    const action = { kind: 'parallel', ...next } as const
    void follow({ action, reply: hub.call(dock.sessionId, action) })
  }

  function openPanel() {
    const target = hub?.currentDock() ?? dock
    if (!target) {
      setFeedback({
        tone: 'err',
        text: '请先打开一个普通对话会话，再从输入栏右侧点「桥接」。',
        en: 'Open a regular conversation session first, then click "Bridge" on the right side of the input bar.',
        at: ++noticeSeq.current,
      })
      return
    }
    try { close?.() } catch { /* ignore */ }
    target.reopen()
  }

  const status = view ? settingsStatusOf(view) : null
  const parallel = view?.parallel
  const isSaving = saving !== null
  const shownEnabled = saving ? saving.enabled : (parallel?.enabled ?? false)
  const shownMax = saving ? saving.max : (parallel && parallel.max > 0 ? parallel.max : 4)
  const loadParts = view ? taskLoad(view) : []

  return <section className="hb-help" lang={locale === 'en' ? 'en' : 'zh-CN'} data-hb="settings-section">
    <div className="hb-help-head">
      <h3>{t('Harness Bridge · 本地会话桥接', 'Harness Bridge · Local Session Bridge', locale)}</h3>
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
    </div>
    <div className="hb-settings-card" data-hb="settings-live">
      {!dock ? (
        <p className="hb-settings-note" role="status" data-hb="settings-unavailable">
          {pluginUpdating ? localize('插件正在更新或重载，完成后会自动恢复。', locale)
            : t('打开一个普通对话会话后，可在这里查看当前桥接状态、开关并行或打开桥接面板。', 'Open a regular conversation session to view bridge status, toggle parallel dispatch, or open the bridge panel here.', locale)}
        </p>
      ) : !view ? (
        hostError !== '' ? (
          <>
            <p className="hb-settings-note" role="status" data-hb="settings-host-error">
              {localize(hostError, locale)}
            </p>
            <div className="hb-settings-actions">
              <button type="button" className="hb-btn" disabled={loading} onClick={load}>
                {loading ? t('重试中…', 'Retrying…', locale) : t('重试', 'Retry', locale)}
              </button>
              <button type="button" className="hb-btn hb-btn--primary" onClick={openPanel}>
                {t('打开桥接面板', 'Open Bridge Panel', locale)}
              </button>
            </div>
          </>
        ) : (
          <p className="hb-settings-note" role="status">{t('正在读取当前会话的桥接状态…', 'Loading bridge status for this session…', locale)}</p>
        )
      ) : (
        <>
          <div className="hb-settings-head">
            <div className="hb-settings-status">
              <span className={`hb-chip hb-tone--${status!.tone}`} data-hb="settings-status">{localize(status!.label, locale)}</span>
              {loadParts.length > 0 && <span className="hb-dim">· {loadParts.map(part => localize(part, locale)).join(' · ')}</span>}
              {view.remembered === true && !status!.label.includes('已记住本机') && !/remembered/i.test(status!.label) && (
                <span className="hb-dim">· {t('已记住本机', 'Remembered', locale)}</span>
              )}
            </div>
            <div className="hb-settings-actions">
              <button type="button" className="hb-btn" disabled={loading} onClick={load}>
                {loading ? t('刷新中…', 'Refreshing…', locale) : t('刷新状态', 'Refresh', locale)}
              </button>
              <button type="button" className="hb-btn hb-btn--primary" onClick={openPanel}>
                {t('打开桥接面板', 'Open Bridge Panel', locale)}
              </button>
            </div>
          </div>
          {hostError !== '' && (
            <p className="hb-notice hb-tone--err" role="status" data-hb="settings-host-error">
              {t('刷新失败：', 'Refresh failed: ', locale)}{localize(hostError, locale)}
            </p>
          )}
          <div className="hb-settings-parallel">
            {parallel ? (
              <div className="hb-parallel" role="group" aria-label={t('同时派多笔', 'Parallel tasks', locale)} aria-busy={isSaving || undefined}>
                <div className="hb-parallel-row">
                  <label className="hb-switch-label">
                    <input type="checkbox" role="switch" className="hb-switch hb-parallel-switch"
                      checked={shownEnabled} disabled={isSaving}
                      onChange={e => void changeParallel({ enabled: e.currentTarget.checked, max: shownMax })} />
                    <span>{t('T3 可以同时派多笔', 'Allow T3 to run parallel tasks', locale)}</span>
                  </label>
                  <label className="hb-parallel-max-label" htmlFor={maxId}>{t('最多', 'Up to', locale)}</label>
                  <select id={maxId} className="hb-select hb-parallel-max" value={shownMax} aria-label={t('最多几个工作会话', 'Max work sessions', locale)}
                    disabled={!shownEnabled || isSaving}
                    onChange={e => void changeParallel({ enabled: shownEnabled, max: Number(e.currentTarget.value) })}>
                    {parallelChoices(shownMax).map(n => <option key={n} value={n}>{localize(parallelLabel(n), locale)}</option>)}
                  </select>
                  <span>{t('个工作会话', 'work sessions', locale)}</span>
                </div>
                <p className="hb-hint">
                  {isSaving ? t('正在保存…刷新只会查看状态，不会重复保存。', 'Saving… Refresh only reads status and will not resubmit.', locale)
                    : parallel.enabled ? t('会自动新建工作会话，权限和当前会话一样，随时可关。同时跑得越多，订阅额度用得越快。', 'Opens work sessions automatically with the same permissions; toggle off anytime. More concurrent tasks consume subscription quota faster.', locale)
                    : t('已关闭：T3 只在当前会话里一笔一笔做。', 'Off: T3 runs tasks one at a time in this session.', locale)}
                  {!isSaving && parallel.enabled && parallel.available === false && t(' 只对记住本机、可发单的连接生效。', ' Applies only to remembered connections with send permission.', locale)}
                  {!isSaving && parallel.enabled && parallel.available !== false && parallel.effective !== undefined && parallel.effective < parallel.max
                    && localize(parallelNow(parallel.max, parallel.effective), locale)}
                </p>
              </div>
            ) : (
              <p className="hb-settings-note">
                {view.enabled
                  ? t('当前宿主版本暂不支持并行工作会话。', 'This host version does not support parallel work sessions yet.', locale)
                  : t('当前会话尚未启用桥接，点「打开桥接面板」启用后即可调整并行设置。', 'Bridge is not enabled for this session yet. Click "Open Bridge Panel" to enable it and configure parallel tasks.', locale)}
              </p>
            )}
          </div>
        </>
      )}
      {/* Failed reads keep the last save result; successful reads clear notices that no longer match. */}
      {feedback && (
        <p className={`hb-notice hb-tone--${feedback.tone}`} role={feedback.tone === 'err' ? 'alert' : 'status'}>
          {locale === 'en' ? (feedback.en ?? localize(feedback.text, locale)) : feedback.text}
        </p>
      )}
    </div>
    <p>
      <strong>{t('已记住本机？', 'Remembered this device?', locale)}</strong>{' '}
      {t('直接在 T3 查任务，有发送权限时也可以提交。重启后无需再次输码。关闭面板不影响授权。要停止自动连接，在「桥接 → 管理连接」中选择「撤销记住本机」。', 'Check tasks directly from T3, or submit new ones when send permission is granted. No re-pairing needed after restart, and closing the panel keeps the grant active. To stop auto-connect, open Bridge → Manage connection → Revoke remembered device.', locale)}
    </p>
    <h4>{t('首次手动连接', 'First-time manual pairing', locale)}</h4>
    <ol>
      <li>{t('在模型选择中选「Flash 1214 · 智能订阅」；若未加载 Smart Flash，仍可查看宿主只读诊断。', 'Choose "Flash 1214 · 智能订阅" (Smart Subscription) in the model picker; if Smart Flash is not loaded, read-only host diagnostics remain available.', locale)}</li>
      <li>{t('在当前根会话输入栏右侧点“桥接”，启用后把完整连接名交给 T3、Cursor 等工具。', 'Click "Bridge" on the right side of the root session input bar, enable it, and share the full connection name with T3, Cursor, or another tool.', locale)}</li>
      <li>{t('工具发起配对后，面板里会出现输码框（等待码约 10 分钟有效），由你本人输入 6 位数字；外部工具、助手或脚本都不能代为确认。', 'After your tool requests pairing, a code box appears in the panel (valid for ~10 min). Enter the 6-digit code yourself—neither tools, assistants, nor scripts can confirm on your behalf.', locale)}</li>
    </ol>
    <p>
      {localize('真实订阅 · 仅当前会话：连接默认只能查看。你勾选发送权限后，外部工具才能向这个会话发送真实任务，会消耗你已有的订阅额度；', locale)}
      {localize('桥接任务只用订阅额度，不扣官方余额。', locale)}
      {localize('勾选不代表替你批准工具调用或审批。', locale)}
    </p>
    <p>{t('手动配对默认空闲 5 分钟或累计 30 分钟自动断开。勾选「本次保持连接 12 小时」后不再因空闲断开，最长 12 小时，断开、停用或重启即失效。断开不等于任务完成；待核实时先在 DSH 核对，不要重发。', 'Manual pairings disconnect automatically after 5 min idle or 30 min total. Checking "Keep connected for 12 hours" prevents idle disconnects for up to 12 hours and expires on disconnect, disable, or restart. Disconnecting does not mean tasks finished; verify pending tasks in DSH instead of resending.', locale)}</p>
    <p>{t('仅本机 DSH 所有者通过本地连接可用；远程浏览器、匿名访问与共享会话一律拒绝。面板只读取和控制当前打开的会话，子代理会话不显示入口。', 'Available only to the local DSH owner over a local connection; remote browsers, anonymous access, and shared sessions are rejected. The panel only inspects and controls the currently open session; subagent sessions hide the entry.', locale)}</p>
  </section>
}

/**
 * DSH's own navigation (`ctx.uiWorkspace.openSession`, dsh-client-ui-workspace) shows a work session the
 * way its session list does. It is read when clicked, never required: without it the button is not offered.
 */
function openInDsh(ctx: Context, sessionId: string): boolean {
  try {
    const workspace = (ctx as unknown as { get(name: string): unknown }).get('uiWorkspace') as
      { openSession?: (target: string) => void } | undefined
    if (typeof workspace?.openSession !== 'function') return false
    workspace.openSession(sessionId)
    return true
  } catch {
    return false
  }
}

type SessionListSnap = {
  byId?: Record<string, {
    id?: string; title?: string; displayTitle?: string; parentId?: string; origin?: string; running?: boolean
    projectionValues?: { subagentCatalog?: { id?: string }[] }
  }>
  projectionsBySession?: Record<string, { values?: { subagentCatalog?: { id?: string }[] } }>
}

function readSessionList(ctx: Context): SessionListSnap | undefined {
  try {
    const list = (ctx.sessions as unknown as { list?: { getSnapshot?: () => SessionListSnap } }).list
    return typeof list?.getSnapshot === 'function' ? list.getSnapshot() : undefined
  } catch {
    return undefined
  }
}

function sessionTitleInDsh(ctx: Context, sessionId: string): string | undefined {
  const row = readSessionList(ctx)?.byId?.[sessionId]
  const raw = (typeof row?.title === 'string' && row.title.trim())
    || (typeof row?.displayTitle === 'string' && row.displayTitle.trim())
    || ''
  if (!raw || raw === sessionId || /^session-[0-9a-f-]{20,}$/i.test(raw)) return undefined
  return raw
}

const subagentChildrenCache = new WeakMap<object, Map<string, string[]>>()

function childrenByParentOf(byId: NonNullable<SessionListSnap['byId']>): Map<string, string[]> {
  const cached = subagentChildrenCache.get(byId)
  if (cached !== undefined) return cached
  const index = new Map<string, string[]>()
  for (const row of Object.values(byId)) {
    if (typeof row?.parentId === 'string' && row.parentId !== '' && typeof row.id === 'string' && row.origin !== 'side' && row.origin !== 'rewind') {
      let children = index.get(row.parentId)
      if (children === undefined) {
        children = []
        index.set(row.parentId, children)
      }
      children.push(row.id)
    }
  }
  subagentChildrenCache.set(byId, index)
  return index
}

function subagentsInDsh(ctx: Context, sessionId: string): SubagentSummary | undefined {
  const snap = readSessionList(ctx)
  if (!snap) return undefined
  const ids = new Set<string>()
  const catalog = snap.projectionsBySession?.[sessionId]?.values?.subagentCatalog
    ?? snap.byId?.[sessionId]?.projectionValues?.subagentCatalog
  if (Array.isArray(catalog)) {
    for (const entry of catalog) if (typeof entry?.id === 'string' && entry.id !== '') ids.add(entry.id)
  }
  if (snap.byId) {
    const children = childrenByParentOf(snap.byId).get(sessionId)
    if (children) {
      for (const childId of children) ids.add(childId)
    }
  }
  if (ids.size === 0) return undefined
  let running = 0
  for (const id of ids) if (snap.byId?.[id]?.running === true) running++
  return { total: ids.size, running }
}

function subscribeSessionList(ctx: Context): SessionsSubscribe | undefined {
  try {
    const list = (ctx.sessions as unknown as { list?: { subscribe?: (fn: () => void) => () => void } }).list
    return typeof list?.subscribe === 'function' ? fn => list.subscribe!(fn) : undefined
  } catch {
    return undefined
  }
}

const SETTINGS_BASE = /^(?:设置|Settings|Preferences)$/i
const SHORTCUT_TAIL = /\s*(?:[（(]\s*)?(?:(?:Ctrl|Control|Cmd|Command|Meta|Alt|Option|Shift|Super|⌘|⌃|⌥|⇧)\s*(?:\+\s*)?)+(?:,|Comma|\.|F\d{1,2}|[A-Za-z0-9])(?:\s*[)）])?$/i
const MODELS_NAV = /^(?:模型|Models?)$/i
const MENU_LAUNCHER_ARIA = /^(?:账号菜单|账户菜单|用户菜单|设置菜单|打开设置|Account menu|User menu|Settings menu|Open settings|Settings|设置)$/i

function isSettingsText(raw: string): boolean {
  const text = raw.replace(/\s+/g, ' ').trim()
  if (!text) return false
  if (SETTINGS_BASE.test(text)) return true
  const stripped = text.replace(SHORTCUT_TAIL, '').trim()
  return stripped !== text && SETTINGS_BASE.test(stripped)
}

/** Open DSH's own 「设置 → 模型」 modal directly from the client window; resolves true only once Models is clicked. */
async function openModelSettingsInDsh(doc: Document): Promise<boolean> {
  const norm = (el: HTMLElement) => (el.textContent ?? '').replace(/\s+/g, ' ').trim()
  const visible = (el: HTMLElement) => {
    if (!el.isConnected || el.closest('.hb-modal')) return false
    const r = el.getBoundingClientRect()
    return r.width > 0 && r.height > 0
  }
  const clickModels = (): boolean => {
    const nav = [...doc.querySelectorAll<HTMLElement>('button, [role="tab"], a')].find(el => {
      if (!visible(el)) return false
      const popup = el.getAttribute('aria-haspopup')
      if (popup === 'menu' || popup === 'listbox') return false
      return MODELS_NAV.test(norm(el))
    })
    if (!nav) return false
    nav.click()
    return true
  }
  const clickSettings = (): boolean => {
    const findIn = (sel: string) => [...doc.querySelectorAll<HTMLElement>(sel)].find(el => {
      if (!visible(el)) return false
      const text = norm(el)
      return text ? isSettingsText(text) : isSettingsText(el.getAttribute('aria-label') ?? '')
    })
    const btn = findIn('[role="menuitem"]') ?? findIn('[role="menu"] button') ?? findIn('button')
    if (!btn) return false
    btn.click()
    return true
  }
  const findLauncher = (): HTMLElement | undefined => {
    const buttons = [...doc.querySelectorAll<HTMLElement>('button[aria-label]')].filter(visible)
    return buttons.find(el => /^(?:账号菜单|Account menu)$/i.test((el.getAttribute('aria-label') ?? '').trim()))
      ?? buttons.find(el => {
        const aria = (el.getAttribute('aria-label') ?? '').trim()
        return MENU_LAUNCHER_ARIA.test(aria) || isSettingsText(aria)
      })
  }
  const waitFor = (check: () => boolean): Promise<boolean> => new Promise(resolve => {
    if (check()) { resolve(true); return }
    let tries = 0
    const timer = setInterval(() => {
      if (check()) { clearInterval(timer); resolve(true); return }
      if (++tries >= 25) { clearInterval(timer); resolve(false) }
    }, 60)
  })
  // Allow the top-layer bridge dialog to finish closing before querying interactive controls behind it.
  await new Promise(resolve => setTimeout(resolve, 0))
  if (clickModels()) return true
  if (clickSettings()) return waitFor(clickModels)
  const menu = findLauncher()
  if (!menu) return false
  menu.click()
  if (!await waitFor(clickSettings)) return false
  return waitFor(clickModels)
}

export function apply(ctx: Context) {
  const caps = createDshClientCaps(ctx as unknown as ClientCapsContext)
  const localeToken = Symbol('harness-bridge:host-locale')
  const saves = new Map<string, ParallelSave>()
  async function invoke(sessionId: string, action: PanelAction, stillWanted?: () => boolean, signal?: AbortSignal) {
    const value = action.kind === 'read'
      ? signal !== undefined
        ? await request(ctx, sessionId, action, stillWanted, signal)
        : stillWanted !== undefined
          ? await request(ctx, sessionId, action, stillWanted)
          : await request(ctx, sessionId, action)
      : await request(ctx, sessionId, action)
    return parseView(value, sessionId)
  }
  function call(sessionId: string, action: PanelAction, stillWanted?: () => boolean, signal?: AbortSignal) {
    if (action.kind !== 'parallel') return invoke(sessionId, action, stillWanted, signal)
    const prior = saves.get(sessionId)
    if (prior) {
      if (prior.action.enabled === action.enabled && prior.action.max === action.max) return prior.reply
      return Promise.reject(new Error('正在保存本会话的并行设置，请稍后刷新。'))
    }
    const reply = invoke(sessionId, action).finally(() => saves.delete(sessionId))
    saves.set(sessionId, { action, reply })
    return reply
  }
  const docks = new Map<string, ActiveDock>()
  const dockListeners = new Set<() => void>()
  const notifyDocks = () => { for (const fn of dockListeners) fn() }
  const hub: SettingsHub = {
    caps,
    currentDock: () => {
      let last: ActiveDock | undefined
      for (const item of docks.values()) last = item
      return last
    },
    subscribe: listener => {
      dockListeners.add(listener)
      return () => { dockListeners.delete(listener) }
    },
    registerDock: (sessionId, reopen, toggle) => {
      const entry: ActiveDock = { sessionId, reopen, toggle }
      docks.delete(sessionId)
      docks.set(sessionId, entry)
      notifyDocks()
      return () => {
        if (docks.get(sessionId) === entry) {
          docks.delete(sessionId)
          notifyDocks()
        }
      }
    },
    saves,
    call: async (sessionId, action, stillWanted, signal) => {
      const remote = (ctx as unknown as { remote?: { $host?: { isLoopback?: boolean } } }).remote
      if (!remote?.$host) throw Object.assign(new Error('Harness Bridge remote is not mounted'), { code: 'harness-bridge/not-loaded' })
      return call(sessionId, action, stillWanted, signal)
    },
  }
  ctx.effect(() => {
    const sheet = document.createElement('style')
    sheet.dataset.harnessBridge = ''
    sheet.textContent = __BRIDGE_CSS__
    document.head.appendChild(sheet)
    const stopLocale = caps.observeHostLocale(next => setHostUiLocale(next, localeToken))
    const stopShortcut = caps.registerToggleShortcut('harness-bridge.toggle-panel', () => hub.currentDock()?.toggle())
    return () => {
      stopShortcut()
      stopLocale()
      setHostUiLocale(undefined, localeToken)
      sheet.remove()
      docks.clear()
      dockListeners.clear()
    }
  }, 'harness-bridge: styles')
  ctx.slots.inject('conversation.input.right', () => ctx.slots.register({
    name: 'conversation.input.right', id: 'harness-bridge', order: 96,
    inject: sessionId => ({
      caps,
      sessionId: String(sessionId),
      readOnly: ctx.sessions.subagentAddress(sessionId) !== undefined,
      channel: (action, stillWanted, signal) => call(String(sessionId), action, stillWanted, signal),
      openSession: id => openInDsh(ctx, id),
      openSettings: async () => (await caps.openSettingsSection('models')) || openModelSettingsInDsh(document),
      sessionTitle: id => sessionTitleInDsh(ctx, id),
      subagentsOf: id => subagentsInDsh(ctx, id),
      subscribeSessions: subscribeSessionList(ctx),
      registerDock: hub.registerDock,
    } satisfies Seat),
  }, Dock))
  ctx.slots.inject('settings.section', () => ctx.slots.register({
    name: 'settings.section', id: 'harness-bridge', order: 46, label: t('Harness Bridge · 本地桥接', 'Harness Bridge · Local Bridge'),
    inject: () => ({ hub }),
  }, BridgeInfo))
}
