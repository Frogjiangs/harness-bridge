/**
 * Lightweight structural feature detection for DSH 0.4+ client services
 * with graceful fallback to DSH 0.3.
 *
 * Pure structural types only: zero runtime or type imports from DSH host/client packages,
 * keeping Host (`tsconfig.json`) and Client (`tsconfig.client.json`) builds
 * decoupled and compatible across DSH 0.3.x and 0.4.x+.
 */
import { localize, type UiLocale } from './i18n.ts'

/** Minimal duck-typed client context surface probed at runtime. */
export interface ClientCapsContext {
  readonly get?: (name: string) => unknown
  readonly on?: (event: string, listener: (...args: unknown[]) => void) => (() => void) | void
  readonly settingsNavigation?: unknown
  readonly locale?: unknown
  readonly pluginChanges?: unknown
  readonly shortcuts?: unknown
  readonly uiSession?: unknown
  readonly 'uiSession:sessionStatus'?: unknown
  readonly 'uiSession.sessionStatus'?: unknown
}

export interface DshClientCaps {
  /** Open a DSH settings section via native `ctx.settingsNavigation.open({ section })`; returns `false` to fall back. */
  openSettingsSection(section: string): Promise<boolean>
  /** Read current normalized DSH locale (`'zh' | 'en'`), or `undefined` when unavailable / unrecognized. */
  readHostLocale(): UiLocale | undefined
  /** Read initial DSH locale and subscribe to runtime locale changes (`locale.subscribe` & `locale/change`). */
  observeHostLocale(onChange: (locale: UiLocale | undefined) => void): () => void
  observePluginUpdating(packageName: string, onChange: (updating: boolean) => void): () => void
  registerToggleShortcut(commandId: string, onToggle: () => void): () => void
  readNativePendingInteraction(sessionId: string): { kind: string } | undefined
  subscribeSessionStatus(listener: () => void): () => void
}

type Observable<T> = { getSnapshot(): T; subscribe(listener: () => void): () => void }
type SessionTable = ReadonlyMap<string, { pendingInteraction?: { kind?: unknown } }>
const noop = () => {}

function optionalSubscription(install: () => (() => void) | undefined): () => void {
  try {
    let off = install()
    return () => {
      const dispose = off
      off = undefined
      try { dispose?.() } catch { /* withdrawn during reload */ }
    }
  } catch { return noop }
}

function readService(ctx: ClientCapsContext | undefined, key: string): unknown {
  if (ctx === null || ctx === undefined || typeof ctx !== 'object') return undefined
  try {
    if (typeof ctx.get === 'function') {
      const service = ctx.get(key)
      if (service !== undefined) return service
    }
  } catch { /* fall through to own property check */ }
  try {
    if (Object.prototype.hasOwnProperty.call(ctx, key)) {
      return (ctx as Record<string, unknown>)[key]
    }
  } catch { /* ignore */ }
  return undefined
}

function extractLocaleTag(raw: unknown, depth = 0): string | undefined {
  if (depth > 2 || raw === null || raw === undefined) return undefined
  if (typeof raw === 'string') return raw
  if (typeof raw !== 'object') return undefined
  const obj = raw as {
    active?: unknown
    locale?: unknown
    current?: unknown
    id?: unknown
    getLocale?: () => unknown
    getSnapshot?: () => unknown
  }
  try {
    if (typeof obj.getLocale === 'function') {
      const tag = extractLocaleTag(obj.getLocale(), depth + 1)
      if (tag !== undefined) return tag
    }
  } catch { /* try next shape */ }
  try {
    if (typeof obj.getSnapshot === 'function') {
      const tag = extractLocaleTag(obj.getSnapshot(), depth + 1)
      if (tag !== undefined) return tag
    }
  } catch { /* try next shape */ }
  for (const field of [obj.active, obj.locale, obj.current, obj.id]) {
    if (typeof field === 'string' && field.trim().length > 0) return field
  }
  return undefined
}

/** Normalize a DSH locale snapshot or BCP-47 tag (e.g. `'en-US'`, `'zh-CN'`) to `'en' | 'zh'`. */
export function normalizeHostLocale(raw: unknown): UiLocale | undefined {
  const tag = extractLocaleTag(raw)
  if (tag === undefined) return undefined
  const lower = tag.trim().toLowerCase()
  if (!lower) return undefined
  if (lower === 'en' || lower.startsWith('en-') || lower.startsWith('en_')) return 'en'
  if (lower === 'zh' || lower.startsWith('zh-') || lower.startsWith('zh_')) return 'zh'
  return undefined
}

export function createDshClientCaps(ctx: ClientCapsContext | undefined): DshClientCaps {
  async function openSettingsSection(section: string): Promise<boolean> {
    if (typeof section !== 'string' || section.length === 0) return false
    const nav = readService(ctx, 'settingsNavigation') as { open?: (target: { section: string }) => unknown } | undefined
    if (nav === null || nav === undefined || typeof nav.open !== 'function') return false
    try {
      const outcome = await nav.open({ section })
      return outcome !== false
    } catch {
      return false
    }
  }

  function readHostLocale(): UiLocale | undefined {
    const raw = readService(ctx, 'locale')
    return normalizeHostLocale(raw)
  }

  function observeHostLocale(onChange: (locale: UiLocale | undefined) => void): () => void {
    let active = true
    const notify = (next: UiLocale | undefined) => {
      if (!active) return
      try { onChange(next) } catch { /* ignore listener errors */ }
    }
    notify(readHostLocale())

    const disposers: Array<() => void> = []
    const svc = readService(ctx, 'locale') as { subscribe?: (fn: () => void) => unknown } | undefined
    if (svc !== null && svc !== undefined && typeof svc.subscribe === 'function') {
      try {
        const unsub = svc.subscribe(() => notify(readHostLocale()))
        if (typeof unsub === 'function') disposers.push(unsub as () => void)
      } catch { /* ignore */ }
    }
    if (ctx !== null && ctx !== undefined && typeof ctx.on === 'function') {
      try {
        const off = ctx.on('locale/change', (snapshot?: unknown) => {
          const fromEvent = normalizeHostLocale(snapshot)
          notify(fromEvent ?? readHostLocale())
        })
        if (typeof off === 'function') disposers.push(off)
      } catch { /* ignore */ }
    }

    return () => {
      active = false
      for (const dispose of disposers.splice(0).reverse()) {
        try { dispose() } catch { /* ignore */ }
      }
    }
  }

  function observePluginUpdating(packageName: string, onChange: (updating: boolean) => void) {
    const changes = readService(ctx, 'pluginChanges') as { bundle(name: string): Observable<boolean> } | undefined
    let source: Observable<boolean> | undefined
    try { source = changes?.bundle(packageName) } catch { /* no bundle ledger */ }
    let active = true
    const update = () => {
      if (!active) return
      let updating = false
      try { updating = source?.getSnapshot() === true } catch { /* ledger unavailable */ }
      onChange(updating)
    }
    const stop = optionalSubscription(() => source?.subscribe(update))
    if (stop === noop) source = undefined
    update()
    return () => { active = false; stop() }
  }

  function registerToggleShortcut(commandId: string, onToggle: () => void) {
    const shortcuts = readService(ctx, 'shortcuts') as { register(command: object): () => void } | undefined
    return optionalSubscription(() => shortcuts?.register({
      id: commandId, label: () => localize('切换桥接面板'), aliases: [], defaults: {},
      regions: ['page'], modals: ['harness-bridge'],
      resolve({ modal, region }: { modal?: string | null; region?: string } = {}) {
        if ((modal && modal !== 'harness-bridge') || (region && region !== 'page')) return { status: 'pass' }
        return { status: 'handled', run: onToggle }
      },
    }))
  }

  function sessionStatus(): Observable<SessionTable> | undefined {
    try {
      return (readService(ctx, 'uiSession:sessionStatus') ?? readService(ctx, 'uiSession.sessionStatus')
        ?? (readService(ctx, 'uiSession') as { sessionStatus?: unknown } | undefined)?.sessionStatus) as Observable<SessionTable> | undefined
    } catch { return undefined }
  }
  function readNativePendingInteraction(sessionId: string) {
    try {
      const kind = sessionStatus()?.getSnapshot().get(sessionId)?.pendingInteraction?.kind
      return typeof kind === 'string' && kind.trim() ? { kind } : undefined
    } catch { return undefined }
  }
  const subscribeSessionStatus = (listener: () => void) => optionalSubscription(() => sessionStatus()?.subscribe(listener))

  return { openSettingsSection, readHostLocale, observeHostLocale, observePluginUpdating,
    registerToggleShortcut, readNativePendingInteraction, subscribeSessionStatus }
}
