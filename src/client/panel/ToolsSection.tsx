/**
 * The tools of this computer that work with this chat: those that have access, then the form that gives access to one more.
 * With none yet, the form is what the panel opens with.
 */
import { memo, useCallback, useEffect, useRef, useState } from 'react'
import type { BridgeView } from '../panel-jobs.ts'
import { EnrollProfile, type EnrollProfileProps } from './EnrollProfile.tsx'
import { RememberedProfiles, type RememberedProfilesProps } from './RememberedProfiles.tsx'

/** Whether the panel can give tools access of their own here. An older host cannot, nor can the simulation. */
export const offersTools = (view: BridgeView) => view.canEnrollProfile === true

export const ToolsSection = memo(function ToolsSection({ manualBelow, reasonAbove, ...shared }: Omit<RememberedProfilesProps, 'profiles' | 'setupOpen' | 'onSetupOpen'>
  & Pick<EnrollProfileProps, 'manualBelow' | 'reasonAbove'>) {
  const { view } = shared
  const profiles = view.rememberedProfiles ?? []
  const root = useRef<HTMLDivElement>(null)
  const [setupOpen, setSetupOpen] = useState<string>()
  const [toFocus, setToFocus] = useState<string>()
  // A row that goes takes its open setup along: nothing is open then, and the same name given access later starts folded.
  if (setupOpen !== undefined && !profiles.some(r => r.profile === setupOpen && r.sessionId === view.sessionId && !r.unreadable)) setSetupOpen(undefined)
  const onSetupOpen = useCallback((profile: string, open: boolean) => {
    setSetupOpen(now => open ? profile : now === profile ? undefined : now)
  }, [])
  // The next step is on the new tool's row, so it opens there. The focus follows unless the owner has moved it elsewhere.
  const onSaved = useCallback((profile: string, focus: boolean) => {
    setSetupOpen(profile)
    if (focus) setToFocus(profile)
  }, [])
  useEffect(() => {
    if (toFocus === undefined) return
    setToFocus(undefined)
    const row = [...root.current?.querySelectorAll<HTMLElement>('[data-hb-tool]') ?? []].find(li => li.dataset.hbTool === toFocus)
    const next = row?.querySelector<HTMLElement>('.hb-tool-setup .hb-details-body button:not(:disabled)') ?? row?.querySelector<HTMLElement>('.hb-tool-setup > summary')
    next?.focus({ preventScroll: true })
    row?.scrollIntoView?.({ block: 'nearest' })
  }, [toFocus])

  if (!profiles.length && !offersTools(view)) return null
  return (
    <div className="hb-tools" data-hb="tools" ref={root}>
      {profiles.length > 0 && <RememberedProfiles {...shared} profiles={profiles} setupOpen={setupOpen} onSetupOpen={onSetupOpen} />}
      {offersTools(view) && (
        <EnrollProfile {...shared} first={!view.enabled && profiles.length === 0} manualBelow={manualBelow} reasonAbove={reasonAbove} onSaved={onSaved} />
      )}
    </div>
  )
})
