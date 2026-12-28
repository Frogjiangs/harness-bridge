/** Which tools this computer has: asked for when a card that offers tools comes open or tools with access are listed, never by the panel's refresh. */
import { useCallback, useEffect, useRef, useState, type SyntheticEvent } from 'react'
import type { InstalledClient, InstalledState } from '../../client-installed.ts'
import type { McpClient } from '../../client-catalog.ts'
import type { ClientConfigRunner } from './PanelPrimitives.tsx'

const NOT_KNOWN: readonly InstalledClient[] = []

const withStates = (list: readonly InstalledClient[], states: ReadonlyMap<McpClient, InstalledState>) =>
  list.some(c => (states.get(c.id) ?? c.state) !== c.state) ? list.map(c => ({ ...c, state: states.get(c.id) ?? c.state })) : list

/**
 * `installed` stays empty, and the cards as they were, until an answer arrives. No answer is no error: an older host is never
 * asked, and a failed look changes nothing. The look takes no lock, so the panel stays usable meanwhile. `listed`: tools are
 * on the panel already, and each says there whether it is set up.
 */
export function useInstalledClients(scan: (() => Promise<readonly InstalledClient[] | undefined>) | undefined, runConfig: ClientConfigRunner, listed: boolean) {
  const [installed, setInstalled] = useState(NOT_KNOWN)
  const mounted = useRef(false)
  const looking = useRef(false)
  /** What was written or undone here since the look began. Its answer may be older. */
  const changed = useRef(new Map<McpClient, InstalledState>())
  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])

  const look = useCallback(() => {
    if (!scan || looking.current) return
    looking.current = true
    changed.current.clear()
    void (async () => {
      try {
        const found = await scan()
        if (found && mounted.current) setInstalled(withStates(found, changed.current))
      } catch { /* The usual order stays. */ } finally { looking.current = false }
    })()
  }, [scan])
  useEffect(() => { if (listed) look() }, [listed, look])
  const onCardToggle = useCallback((event: SyntheticEvent<HTMLDetailsElement>) => {
    if (event.target === event.currentTarget && event.currentTarget.open) look()
  }, [look])

  /** A tool set up, updated or undone right here says so at once, without looking again. */
  const onClientConfig = useCallback<ClientConfigRunner>(async action => {
    const result = await runConfig(action)
    if (result !== null && typeof result !== 'string') {
      const state = result.status === 'written' && result.notices?.includes('codebuddy-next') ? 'outdated' // The other file is still to do.
        : result.status === 'written' || result.status === 'already-configured' ? 'configured'
        : result.status === 'undone' ? result.mode === 'update' ? 'outdated' : 'installed' : undefined
      if (state) {
        changed.current.set(result.client, state)
        setInstalled(list => withStates(list, new Map([[result.client, state]])))
      }
    }
    return result
  }, [runConfig])

  return { installed, onCardToggle, onClientConfig }
}

/**
 * The list one card is arranged by. Once the owner is at work in the card, or only moving the mouse in it, a late answer changes no
 * more than the words beside the names: a browser drops the keyboard focus from a control that is moved, and a click aimed at one
 * name would land on another. The next arrangement comes when the card has been closed.
 */
export function useCardOrder(installed: readonly InstalledClient[], onToggle?: (event: SyntheticEvent<HTMLDetailsElement>) => void) {
  const [held, setHeld] = useState<readonly InstalledClient[]>()
  const hold = () => setHeld(list => list ?? installed)
  return {
    order: held ?? installed,
    /** For the card's body. A move, not an arrival: an opened card scrolls itself under a mouse that rests. */
    inUse: { onFocus: hold, onClick: hold, onPointerMove: hold },
    onCardToggle: (event: SyntheticEvent<HTMLDetailsElement>) => {
      if (event.target === event.currentTarget && !event.currentTarget.open) setHeld(undefined)
      onToggle?.(event)
    },
  }
}
