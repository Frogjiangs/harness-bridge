/**
 * Following the main session's line is Smart Flash's own work (`followPick`, in every version the bridge dispatches on).
 * The bridge used to copy the pick itself for a Smart Flash without it; now it sets nothing there, so it can neither
 * overwrite what the user picked on a work session nor push a main session's pay-as-you-go pick onto one.
 */
import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { SUBSCRIPTIONS_SERVICE, subscriptionsOf } from '../../../src/live-service.ts'

describe('C4 · the bridge never copies a line pick itself', () => {
  it.each(['go', 'deepseek-api'])('without followPick, a main session on %s leaves the work session as it is', async main => {
    const ctx = new Context()
    try {
      const picks = new Map([['main', main], ['t3-w1', 'ollama']])
      const calls: unknown[][] = []
      await ctx.plugin({
        name: 'flash-without-follow(test)',
        apply(c: Context) {
          c.provide(SUBSCRIPTIONS_SERVICE as never, {
            apiVersion: 1, project: (id: string) => ({ pick: picks.get(id) ?? 'auto', meters: {} }),
            pick: (...args: unknown[]) => { calls.push(args) }, owns: () => false,
          } as never)
        },
      })
      const flash = subscriptionsOf(ctx)!
      flash.followPick!('t3-w1', 'main')
      flash.followPick!('t3-new', 'main')
      expect(calls).toEqual([])
      expect(flash.view('t3-w1').pick).toBe('ollama')
      expect(flash.view('t3-new').pick).toBe('auto')
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('hands followPick to Smart Flash unchanged', async () => {
    const ctx = new Context()
    try {
      const follows: unknown[][] = [], calls: unknown[][] = []
      await ctx.plugin({
        name: 'flash-with-follow(test)',
        apply(c: Context) {
          c.provide(SUBSCRIPTIONS_SERVICE as never, {
            apiVersion: 1, project: () => ({ pick: 'auto', meters: {} }), owns: () => false,
            pick: (...args: unknown[]) => { calls.push(args) }, followPick: (...args: unknown[]) => { follows.push(args) },
          } as never)
        },
      })
      subscriptionsOf(ctx)!.followPick!('t3-w1', 'main')
      expect(follows).toEqual([['t3-w1', 'main']])
      expect(calls).toEqual([])
    } finally {
      await ctx.fiber.dispose()
    }
  })
})
