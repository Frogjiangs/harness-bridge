/**
 * Browser chrome & accessibility hook for SessionPanel:
 * responsive narrow/sub-page breakpoints, IntersectionObserver visibility, focus recovery,
 * queue/manage/confirm focus handoffs, and unified Home/End/Ctrl+F/8-layer Esc keyboard handling.
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type FocusEvent, type KeyboardEvent, type RefObject } from 'react'
import type { BatchReview, BridgeView, JobAction } from '../panel-jobs.ts'
import { focusLost, isImeKey, keepsHomeEnd, rowFallbackButton, type ManageConfirm, type RememberStep } from './PanelPrimitives.tsx'

export type UsePanelChromeOptions = {
  view: BridgeView
  panelRef: RefObject<HTMLElement | null>
  jobsSectionRef: RefObject<HTMLElement | null>
  manageToggleRef: RefObject<HTMLButtonElement | null>
  manageBackRef: RefObject<HTMLButtonElement | null>
  footerCloseRef: RefObject<HTMLButtonElement | null>
  queueToggleRef: RefObject<HTMLButtonElement | null>
  findButtonRef: RefObject<HTMLButtonElement | null>
  findInputRef: RefObject<HTMLInputElement | null>
  batchCancelRef: RefObject<HTMLButtonElement | null>
  batchTriggerRef: RefObject<HTMLButtonElement | null>
  manageCancelRef: RefObject<HTMLButtonElement | null>
  revokeBtnRef: RefObject<HTMLButtonElement | null>
  disableBtnRef: RefObject<HTMLButtonElement | null>
  cleanupToggleRef: RefObject<HTMLButtonElement | null>
  cleanupCancelRef: RefObject<HTMLButtonElement | null>
  refocusRef: RefObject<boolean>
  queueFocusRef: RefObject<'expanded' | 'collapsed' | null>
  running: string | null
  manageOpen: boolean
  rememberStep: RememberStep
  manageConfirm: ManageConfirm | null
  confirming: JobAction | null
  batchConfirm: BatchReview | null
  cleanupAsk: boolean
  finding: boolean
  showQueue: boolean
  showAll: boolean
  focusedJob: string | undefined
  firstShownId: string | undefined
  onSetFocusedJob: (id: string | undefined) => void
  onSetManageOpen: (open: boolean) => void
  onSetRememberStep: (step: RememberStep) => void
  onSetManageConfirm: (confirm: ManageConfirm | null) => void
  onSetConfirming: (action: JobAction | null) => void
  onSetBatchConfirm: (batch: BatchReview | null) => void
  onSetCleanupAsk: (ask: boolean) => void
  onOpenFind: () => void
  onCloseFind: () => void
}

export function usePanelChrome({
  view, panelRef, jobsSectionRef, manageToggleRef, manageBackRef, footerCloseRef,
  queueToggleRef, findButtonRef, findInputRef, batchCancelRef, batchTriggerRef,
  manageCancelRef, revokeBtnRef, disableBtnRef, cleanupToggleRef, cleanupCancelRef,
  refocusRef, queueFocusRef, running, manageOpen, rememberStep, manageConfirm,
  confirming, batchConfirm, cleanupAsk, finding, showQueue, showAll, focusedJob, firstShownId,
  onSetFocusedJob, onSetManageOpen, onSetRememberStep, onSetManageConfirm,
  onSetConfirming, onSetBatchConfirm, onSetCleanupAsk, onOpenFind, onCloseFind,
}: UsePanelChromeOptions) {
  const [narrowPanel, setNarrowPanel] = useState(() =>
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(max-width: 400px)').matches
      : false,
  )
  // Promote 管理连接 to a full in-panel sub-page on narrow (<=600px, covering 544/360) or short windows.
  const [manageAsPage, setManageAsPage] = useState(() =>
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(max-width: 600px), (max-height: 520px)').matches
      : false,
  )
  const wasManagePage = useRef(false)
  const shownManageConfirm = useRef<ManageConfirm | null>(null)
  const shownBatchConfirm = useRef(false)
  const shownCleanupAsk = useRef(false)
  const focusTrack = useRef<{ inPanel: boolean; row: HTMLElement | null }>({ inPanel: false, row: null })

  useLayoutEffect(() => {
    const el = panelRef.current
    if (!el) return
    const mqPage = typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(max-width: 600px), (max-height: 520px)')
      : null
    const update = () => {
      const w = el.getBoundingClientRect().width
      if (w > 0) setNarrowPanel(w <= 400)
      setManageAsPage(Boolean(mqPage?.matches) || (w > 0 && w <= 400))
    }
    update()
    const cleanups: (() => void)[] = []
    if (typeof ResizeObserver !== 'undefined') {
      const ro = new ResizeObserver(update)
      ro.observe(el)
      cleanups.push(() => ro.disconnect())
    }
    if (mqPage) {
      mqPage.addEventListener?.('change', update)
      cleanups.push(() => mqPage.removeEventListener?.('change', update))
    }
    if (typeof window !== 'undefined' && typeof window.matchMedia === 'function' && typeof ResizeObserver === 'undefined') {
      const mq = window.matchMedia('(max-width: 400px)')
      const onChange = () => setNarrowPanel(mq.matches)
      mq.addEventListener?.('change', onChange)
      cleanups.push(() => mq.removeEventListener?.('change', onChange))
    }
    return () => { for (const fn of cleanups) fn() }
  }, [panelRef])

  useEffect(() => {
    if (finding) findInputRef.current?.focus()
  }, [finding, findInputRef])

  useEffect(() => {
    const inPage = (view.enabled || !!view.profileCount) && manageOpen && manageAsPage
    const was = wasManagePage.current
    wasManagePage.current = inPage
    if (inPage) manageBackRef.current?.focus({ preventScroll: true })
    else if (was && focusLost()) (manageToggleRef.current ?? footerCloseRef.current)?.focus({ preventScroll: true })
  }, [view.enabled, view.profileCount, manageOpen, manageAsPage, manageBackRef, manageToggleRef, footerCloseRef])

  useEffect(() => {
    if (!refocusRef.current) return
    refocusRef.current = false
    if (focusLost()) (manageToggleRef.current ?? footerCloseRef.current)?.focus()
  }, [view, manageOpen, refocusRef, manageToggleRef, footerCloseRef])

  // Move focus cleanly after queue expand/collapse unmounts the clicked button.
  useEffect(() => {
    const action = queueFocusRef.current
    if (action === null) return
    queueFocusRef.current = null
    if (action === 'expanded') {
      const firstQueued = jobsSectionRef.current?.querySelector<HTMLElement>('li.hb-job[data-hb-queued="true"]:not([hidden])')
      ;(firstQueued ?? queueToggleRef.current ?? panelRef.current)?.focus({ preventScroll: true })
    } else {
      ;(queueToggleRef.current ?? panelRef.current)?.focus({ preventScroll: true })
    }
  }, [showQueue, jobsSectionRef, queueFocusRef, queueToggleRef, panelRef])

  useEffect(() => {
    const prev = shownManageConfirm.current
    shownManageConfirm.current = manageConfirm
    if (manageConfirm !== null) manageCancelRef.current?.focus()
    else if (prev !== null && focusLost()) {
      const opener = prev === 'revoke' ? revokeBtnRef.current : disableBtnRef.current
      if (opener !== null && !opener.disabled) opener.focus()
      else manageToggleRef.current?.focus()
    }
  }, [manageConfirm, manageCancelRef, revokeBtnRef, disableBtnRef, manageToggleRef])

  useEffect(() => {
    const wasOpen = shownBatchConfirm.current
    shownBatchConfirm.current = batchConfirm !== null
    if (batchConfirm !== null && running === null && (!wasOpen || focusLost() || document.activeElement?.matches(':disabled'))) {
      batchCancelRef.current?.focus()
    } else if (batchConfirm === null && wasOpen && focusLost()) {
      if (batchTriggerRef.current !== null && !batchTriggerRef.current.disabled) batchTriggerRef.current.focus()
      else panelRef.current?.focus({ preventScroll: true })
    }
  }, [batchConfirm, running, batchCancelRef, batchTriggerRef, panelRef])

  useEffect(() => {
    const wasOpen = shownCleanupAsk.current
    shownCleanupAsk.current = cleanupAsk
    if (cleanupAsk) cleanupCancelRef.current?.focus()
    else if (wasOpen && (focusLost() || document.activeElement === panelRef.current)) {
      if (cleanupToggleRef.current !== null && !cleanupToggleRef.current.disabled) cleanupToggleRef.current.focus()
      else panelRef.current?.focus({ preventScroll: true })
    }
  }, [cleanupAsk, cleanupCancelRef, cleanupToggleRef, panelRef])

  // Recover focus if a refresh or layout change unmounted/hid a focused control inside this panel.
  // Scoped to state transitions that can hide or remove controls rather than running on every render.
  useEffect(() => {
    const root = panelRef.current
    if (!root) return
    const active = document.activeElement
    const hiddenActive = active instanceof HTMLElement && root.contains(active) && active.closest('[hidden]') !== null
    if (active instanceof HTMLElement && root.contains(active) && !hiddenActive) {
      focusTrack.current = { inPanel: true, row: active.closest<HTMLElement>('li.hb-job') }
      return
    }
    if (!focusTrack.current.inPanel) return
    if (!focusLost() && !hiddenActive) {
      focusTrack.current = { inPanel: false, row: null }
      return
    }
    const target = rowFallbackButton(focusTrack.current.row) ?? root
    target.focus({ preventScroll: true })
    focusTrack.current = { inPanel: true, row: target.closest<HTMLElement>('li.hb-job') }
  }, [view, showQueue, showAll, manageOpen, finding, confirming, manageConfirm, batchConfirm, cleanupAsk, panelRef])

  // Show the jump only while its task is out of view. Without an observer it always shows.
  const [firstInView, setFirstInView] = useState(false)
  useEffect(() => {
    const row = jobsSectionRef.current?.querySelector<HTMLElement>('.hb-job:not([hidden])')
    if (!row || typeof IntersectionObserver === 'undefined') { setFirstInView(false); return }
    const watch = new IntersectionObserver(([entry]) => setFirstInView(entry !== undefined && entry.intersectionRatio > 0.98),
      { threshold: [0, 0.5, 0.99, 1] })
    watch.observe(row)
    return () => watch.disconnect()
  }, [firstShownId, jobsSectionRef])

  const onPanelFocus = useCallback((e: FocusEvent<HTMLElement>) => {
    const target = e.target
    const row = target instanceof HTMLElement ? target.closest<HTMLElement>('li.hb-job') : null
    focusTrack.current = { inPanel: true, row }
    if (row === null && focusedJob !== undefined) onSetFocusedJob(undefined)
  }, [focusedJob, onSetFocusedJob])

  const onPanelBlur = useCallback((e: FocusEvent<HTMLElement>) => {
    const next = e.relatedTarget
    if (next instanceof Node && panelRef.current?.contains(next)) return
    focusTrack.current = { inPanel: false, row: null }
  }, [panelRef])

  function onPanelKeyDown(e: KeyboardEvent<HTMLElement>) {
    if (isImeKey(e)) return
    const inManagePage = (view.enabled || !!view.profileCount) && manageOpen && manageAsPage
    // Allow Home/End scrolling from buttons, rows and the panel itself; leave inputs and list widgets untouched.
    if (!keepsHomeEnd(e.target) && (e.key === 'Home' || e.key === 'End') &&
        !e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey) {
      const local = e.target instanceof HTMLElement
        ? e.target.closest('.hb-batch-confirm')?.querySelector<HTMLElement>('.hb-batch-list') ??
          e.target.closest<HTMLElement>('.hb-manage') : null
      const scrollHost = local && (local.classList.contains('hb-batch-list') || local.scrollHeight > local.clientHeight)
        ? local : e.currentTarget.querySelector<HTMLElement>('.hb-body')
      if (scrollHost) {
        e.preventDefault()
        e.stopPropagation()
        scrollHost.scrollTop = e.key === 'End' ? scrollHost.scrollHeight : 0
      }
      return
    }
    if (e.ctrlKey && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'f' && findButtonRef.current
      && !view.pending && !confirming && !inManagePage) {
      e.preventDefault()
      e.stopPropagation()
      if (finding) { findInputRef.current?.focus(); findInputRef.current?.select() }
      else onOpenFind()
      return
    }
    // A nested timeline, meter expand, or active IME handles its key first.
    // Unified Esc order (innermost first): confirmations -> remember sub-forms -> 管理连接 -> 查找 -> outer dialog.
    if (e.key === 'Escape') {
      const bodyConfirm = !inManagePage && (confirming !== null || cleanupAsk)
      const hasRememberConfirm = rememberStep === 'revoke' || rememberStep === 'clear-unreadable'
      const hasRememberForm = rememberStep !== 'idle' && !hasRememberConfirm
      const closeLayer =
        manageConfirm !== null ? () => onSetManageConfirm(null)
        : bodyConfirm && confirming !== null ? () => onSetConfirming(null)
        : batchConfirm !== null ? () => onSetBatchConfirm(null)
        : bodyConfirm && cleanupAsk ? () => onSetCleanupAsk(false)
        : hasRememberConfirm ? () => onSetRememberStep('idle')
        : hasRememberForm ? () => onSetRememberStep('idle')
        : manageOpen ? () => {
            onSetManageOpen(false)
            manageToggleRef.current?.focus()
          }
        : finding ? onCloseFind
        : null
      if (closeLayer) {
        e.preventDefault()
        e.stopPropagation()
        if (!e.repeat) closeLayer()
      }
    }
  }

  return { narrowPanel, manageAsPage, firstInView, onPanelFocus, onPanelBlur, onPanelKeyDown }
}
