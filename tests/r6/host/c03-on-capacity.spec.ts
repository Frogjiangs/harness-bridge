/**
 * 0.2.21 C3: live-desktop exposes optional `onCapacity(cb): () => void` wired to
 * Smart Flash's `onLinesChanged`, clears `lineCache` immediately, coalesces bursts,
 * rebinds across Smart Flash reloads, and stays silent when cb reads `flashTotal`.
 */
import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import * as LiveDesktop from '../../../src/live-desktop.ts'
import { SUBSCRIPTIONS_SERVICE } from '../../../src/live-service.ts'

const flushMicrotasks = async () => {
  for (let i = 0; i < 6; i++) await Promise.resolve()
}

describe('0.2.21 C3 · live-desktop onCapacity port wiring', () => {
  it('forwards onLinesChanged, invalidates lineCache immediately, coalesces bursts, and rebinds on reload', async () => {
    const ctx = new Context()
    try {
      let lines = 2
      let version = 1
      const listeners1 = new Set<() => void>()
      const fiber1 = ctx.plugin({
        name: 'flash-1',
        apply(c: Context) {
          c.provide(SUBSCRIPTIONS_SERVICE as never, {
            apiVersion: 1,
            view: () => ({ pick: 'auto', meters: {} }),
            pick: () => {},
            owns: () => false,
            linesVersion: () => version,
            project: () => ({ pick: 'auto', meters: {}, lines }),
            onLinesChanged(cb: () => void) {
              listeners1.add(cb)
              return () => { listeners1.delete(cb) }
            },
          } as never)
        },
      })
      await fiber1

      const createPort = (LiveDesktop as unknown as {
        createLiveDesktopPort?: (c: Context, now?: () => number) => {
          flashTotal?: (sid: string) => number | undefined
          onCapacity?: (cb: () => void) => () => void
        }
      }).createLiveDesktopPort
      expect(typeof createPort).toBe('function')

      let clock = 10_000
      const port = createPort!(ctx, () => clock)
      expect(typeof port.onCapacity).toBe('function')

      // Prime lineCache at clock=10_000.
      expect(port.flashTotal!('s1')).toBe(2)

      let calls = 0
      let seenLines = 0
      const stop = port.onCapacity!(() => {
        calls++
        // Reading flashTotal inside callback gets fresh value immediately (not 5s stale) and never bounces.
        seenLines = port.flashTotal!('s1') ?? 0
      })

      // Simulate line recovery with multiple notifications in the same tick (even before TTL expires).
      lines = 5
      version = 2
      clock = 10_500 // well within LINES_TTL_MS = 5000
      for (const fn of listeners1) { fn(); fn(); fn() }
      await flushMicrotasks()
      expect(calls).toBe(1)
      expect(seenLines).toBe(5)

      // Reload Smart Flash with a brand-new instance: onCapacity rebinds automatically.
      await fiber1.dispose()
      const listeners2 = new Set<() => void>()
      const fiber2 = ctx.plugin({
        name: 'flash-2',
        apply(c: Context) {
          c.provide(SUBSCRIPTIONS_SERVICE as never, {
            apiVersion: 1,
            view: () => ({ pick: 'auto', meters: {} }),
            pick: () => {},
            owns: () => false,
            linesVersion: () => version,
            project: () => ({ pick: 'auto', meters: {}, lines }),
            onLinesChanged(cb: () => void) {
              listeners2.add(cb)
              return () => { listeners2.delete(cb) }
            },
          } as never)
        },
      })
      await fiber2
      await flushMicrotasks()
      const callsAfterReload = calls

      lines = 6
      version = 3
      for (const fn of listeners2) fn()
      await flushMicrotasks()
      expect(calls).toBe(callsAfterReload + 1)
      expect(seenLines).toBe(6)

      stop()
      expect(listeners2.size).toBe(0)
      await fiber2.dispose()
    } finally {
      await ctx.fiber.dispose()
    }
  })
})
