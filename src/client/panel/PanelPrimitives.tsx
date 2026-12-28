/**
 * Shared leaf primitives, DOM/keyboard utilities, and cross-module types for `src/client/panel/*`.
 *
 * Strictly zero `@deepseek-ai/*`, zero CSS, zero sibling `panel/*` imports, and zero runtime `./remote.ts`.
 */
import { useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode, type RefObject } from 'react'
import { localize, t, type UiLocale } from '../i18n.ts'
import {
  anyOf,
  type BridgeView,
  type CopyResult,
  type Notice,
  type PanelAction,
  type SubagentSummary,
} from '../panel-jobs.ts'
import type { Tone } from '../panel-meters.ts'
import type { InstalledClient } from '../../client-installed.ts'
import type { ClientConfigAction, ClientConfigResult } from '../remote.ts'

// The client catalog and its helpers are shared with the CLI. None of them needs the host.
export {
  CLIENT_CONNECT_CATALOG, CLIENT_GROUPS, MCP_CLIENTS, buildClientQuickCommand, clientDisplayName, isDeviceProfileName, isProfileName, resolveClientId, retired,
} from '../../client-catalog.ts'
export { COMMON_NAMES, installedOrder, installedState, quickNames } from '../../client-installed.ts'
export { clientLocations, usesFirstFolder } from '../../client-locations.ts'
export { COMMON_CLIENTS, searchClients } from '../../client-search.ts'
export { isUserWritableClient } from '../../client-write-support.ts'
export { isSafeConnectorCliPath, isSafeConnectorNodePath } from '../../connector-path.ts'

export type ClientConfigRunner = (action: ClientConfigAction) => Promise<ClientConfigResult | string | null>

export type BridgePanelProps = {
  view: BridgeView
  connectorCliPath?: string
  connectorNodePath?: string
  send: (a: PanelAction) => Promise<BridgeView>
  /** Which tools this computer has. Apart from `send`: it changes nothing, and neither waits for an action nor holds one up. */
  scanClients?: () => Promise<readonly InstalledClient[] | undefined>
  close: (restoreFocus?: boolean) => void
  /**
   * The controller's last automatic refresh failed (already in words). `view` is then the
   * last state the host confirmed, and the panel says so instead of presenting it as current.
   */
  refreshError?: string
  /** DSH's own way to show another session (work sessions the bridge opened); absent when the host has none. */
  openSession?: (sessionId: string) => boolean
  /** Open DSH's Settings -> Models page directly when no subscription account is configured yet. */
  openSettings?: () => boolean | Promise<boolean>
  /** Resolve a DSH session's human title from the client session catalog so raw session UUIDs stay hidden. */
  sessionTitle?: (sessionId: string) => string | undefined
  /** Read direct subagent counts for a session from the client session catalog. */
  subagentsOf?: (sessionId: string) => SubagentSummary | undefined
}

/** `holds`: the saved state this notice reports. The notice goes once that is no longer true. */
export type PanelNotice = Notice & { en?: string; holds?: (v: BridgeView) => boolean }

export type ActionPlan = {
  action: string
  actionEn?: string
  done: string | ((v: BridgeView) => string)
  doneEn?: string | ((v: BridgeView) => string)
  check?: (v: BridgeView) => boolean
}

/** Any React event: its native event tells a person's own input from a script's. */
export type Gesture = { nativeEvent: Event }
export type ManageConfirm = 'revoke' | 'disable'
export type RememberStep = 'idle' | 'remember' | 'permission' | 'switch' | 'revoke' | 'clear-unreadable'

export function renderNotice(notice: PanelNotice, locale: UiLocale): string {
  return locale === 'en' ? (notice.en ?? localize(notice.text, locale)) : notice.text
}

export function joinAnyOf(items: readonly string[], locale: UiLocale): string {
  if (locale !== 'en') return anyOf(items)
  const translated = items.map(item => localize(item, 'en'))
  if (translated.length < 2) return translated.join('')
  if (translated.length === 2) return `${translated[0]} or ${translated[1]}`
  return `${translated.slice(0, -1).join(', ')}, or ${translated[translated.length - 1]}`
}

export function RefreshIcon() {
  return (
    <svg className="hb-icon" width="16" height="16" viewBox="0 0 16 16" aria-hidden="true" focusable="false">
      <path d="M13.25 8A5.25 5.25 0 1 1 11.7 4.3L13.25 5.85M13.25 2.75v3.1h-3.1" fill="none" stroke="currentColor"
        strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

export function CloseIcon() {
  return (
    <svg className="hb-icon" width="16" height="16" viewBox="0 0 16 16" aria-hidden="true" focusable="false">
      <path d="M4 4l8 8m0-8-8 8" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
    </svg>
  )
}

export function focusAndScroll(target: HTMLElement | null | undefined) {
  target?.focus({ preventScroll: true })
  // Aligning to the top also scrolls the outer dialog under its sticky header.
  target?.scrollIntoView?.({ block: 'nearest' })
}

export function Section({ title, className, dataHb, sectionRef, focusable, aside, children }: {
  title: string; className?: string; dataHb?: string; sectionRef?: RefObject<HTMLElement | null>; focusable?: boolean
  aside?: ReactNode; children: ReactNode
}) {
  const id = useId()
  return (
    <section ref={sectionRef} tabIndex={focusable ? -1 : undefined}
      className={className ? `hb-section ${className}` : 'hb-section'} data-hb={dataHb} aria-labelledby={id}>
      {aside ? (
        <div className="hb-section-head">
          <h3 className="hb-section-title" id={id}>{title}</h3>
          {aside}
        </div>
      ) : <h3 className="hb-section-title" id={id}>{title}</h3>}
      {children}
    </section>
  )
}

export function Chip({ tone, wrap, children }: { tone: Tone; wrap?: boolean; children: ReactNode }) {
  return <span className={`hb-chip hb-tone--${tone}`} style={wrap ? { whiteSpace: 'normal' } : undefined}>{children}</span>
}

/**
 * Copies a long identifier without making it take room: the clipboard when the WebView allows
 * it, otherwise the identifier is selected for Ctrl+C. The panel says which happened.
 */
export function CopyButton({ value, what, whatEn, target, locale, onResult }: {
  value: string; what: string; whatEn?: string; target: string; locale: UiLocale; onResult: (result: CopyResult) => void
}) {
  const [done, setDone] = useState<CopyResult | null>(null)
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  useEffect(() => () => clearTimeout(timer.current), [])
  function settle(result: CopyResult) {
    setDone(result)
    onResult(result)
    clearTimeout(timer.current)
    timer.current = setTimeout(() => setDone(null), 2000)
  }
  async function copy() {
    if (navigator.clipboard?.writeText) {
      try {
        await navigator.clipboard.writeText(value)
        settle('copied')
        return
      } catch { /* The local WebView can deny clipboard access; select the text instead. */ }
    }
    const element = document.getElementById(target)
    const selection = window.getSelection()
    if (element === null || selection === null) {
      settle('manual')
      return
    }
    const range = document.createRange()
    range.selectNodeContents(element)
    selection.removeAllRanges()
    selection.addRange(range)
    settle('selected')
  }
  return (
    <button type="button" className={done !== null ? 'hb-copy hb-copy--done' : 'hb-copy'}
      aria-label={t(`复制${what}`, `Copy ${whatEn ?? localize(what, 'en')}`, locale)}
      aria-describedby={target} onClick={() => void copy()}>
      {done === 'copied' ? t('已复制', 'Copied', locale) : done === 'selected' ? t('已选中', 'Selected', locale) : t('复制', 'Copy', locale)}
    </button>
  )
}

const ALIAS_PREFIX = 'hb-alias-label:'
const MAX_ALIAS_KEYS = 20

/** The alias the user typed is not echoed back by the Host; keep it beside the generated name so they can tell sessions apart. */
let typedAlias = ''

export function rememberTypedAlias(alias: string) {
  typedAlias = alias
}

export function consumeAliasLabel(name: string): string {
  try {
    const key = ALIAS_PREFIX + name
    if (typedAlias !== '' && localStorage.getItem(key) === null) {
      localStorage.setItem(key, typedAlias)
      // Bound stored alias labels so long-lived sessions never accumulate unbounded localStorage entries.
      const keys: string[] = []
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i)
        if (k && k.startsWith(ALIAS_PREFIX)) keys.push(k)
      }
      if (keys.length > MAX_ALIAS_KEYS) {
        for (const oldKey of keys) {
          if (oldKey !== key) {
            localStorage.removeItem(oldKey)
            if (keys.length - 1 <= MAX_ALIAS_KEYS) break
          }
        }
      }
    }
    typedAlias = ''
    return localStorage.getItem(key) ?? ''
  } catch {
    typedAlias = ''
    return ''
  }
}

export const INTRO_KEY = 'harness-bridge:parallel-intro-0219'

export function introSeen(): boolean {
  try { return globalThis.localStorage?.getItem(INTRO_KEY) === '1' } catch { return true }
}

export function markIntroSeen() {
  try { globalThis.localStorage?.setItem(INTRO_KEY, '1') } catch { /* private mode: the line shows again next time */ }
}

export function byPerson(event: Gesture): boolean {
  return event.nativeEvent.isTrusted
}

export function isImeKey(event: KeyboardEvent): boolean {
  return event.nativeEvent.isComposing || event.key === 'Process' || event.keyCode === 229
}

/** Esc folds an open card first, not the panel around it. */
export function foldOnEscape(event: KeyboardEvent<HTMLDetailsElement>): void {
  const card = event.currentTarget
  if (event.key !== 'Escape' || !card.open || isImeKey(event)) return
  event.preventDefault()
  event.stopPropagation()
  card.open = false
  card.querySelector('summary')?.focus()
}

/** Controls whose own Home/End key edits a caret or moves selection inside the control. */
export function keepsHomeEnd(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false
  if (target.isContentEditable) return true
  const tag = target.tagName
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true
  const role = target.getAttribute('role')
  if (role && /^(?:textbox|searchbox|combobox|listbox|menu|menubar|radiogroup|radio|slider|spinbutton|tab|tablist|tree|grid)$/i.test(role)) {
    return true
  }
  return false
}

/** Focus fell to the page (its element was removed), out of reach of the dialog's keys. */
export function focusLost(): boolean {
  const active = document.activeElement
  return active === null || active === document.body || active === document.documentElement
}

/** A remaining enabled button inside a visible task row, preferring its footer actions. */
export function rowFallbackButton(row: HTMLElement | null): HTMLElement | null {
  if (!row || !row.isConnected || row.hidden || row.closest('[hidden]')) return null
  return row.querySelector<HTMLElement>('.hb-job-foot button:not(:disabled)')
    ?? row.querySelector<HTMLElement>('.hb-job-open:not(:disabled)')
    ?? row.querySelector<HTMLElement>('button:not(:disabled)')
}
