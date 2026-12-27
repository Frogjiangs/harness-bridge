/**
 * 0.2.21 C4: when paired with an older Smart Flash (without `followPick`),
 * `live-service.ts`'s downgrade `followPick` must NOT overwrite a route pick
 * the user manually changed on a work session (both with and without `picked.by`),
 * and must never push a main session's payg pick onto a work session.
 */
import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { SUBSCRIPTIONS_SERVICE, subscriptionsOf } from '../../../src/live-service.ts'

describe('0.2.21 C4 · legacy Smart Flash followPick preserves user override on work session', () => {
  it('does not overwrite work session pick after user changed it (0.2.18+ picked.by and 0.2.17 without picked)', async () => {
    const ctx = new Context()
    try {
      const picks = new Map<string, string>([['main', 'go']])
      const pickedBy = new Map<string, { by?: 't3' | 'user'; at: number }>()
      let includePickedMeta = true
      const pickCalls: Array<{ id: string; value: string; by?: string }> = []

      await ctx.plugin({
        name: 'legacy-flash(test)',
        apply(c: Context) {
          c.provide(SUBSCRIPTIONS_SERVICE as never, {
            apiVersion: 1,
            // Intentionally NO `followPick` method (older Smart Flash 0.2.18/0.2.19).
            project(id: string) {
              const p = pickedBy.get(id)
              return {
                pick: picks.get(id) ?? 'auto',
                meters: {},
                ...(includePickedMeta && p ? { picked: p } : {}),
              }
            },
            pick(id: string, value: string, by?: 't3' | 'user') {
              if (value === 'deepseek-api') throw Error('subscription only')
              pickCalls.push({ id, value, by })
              picks.set(id, value)
              pickedBy.set(id, { ...(by ? { by } : {}), at: Date.now() })
            },
            owns: () => false,
          } as never)
        },
      })

      // 1. First followPick on fresh work session w1 copies main's 'go'.
      subscriptionsOf(ctx)!.followPick!('t3-w1', 'main')
      expect(picks.get('t3-w1')).toBe('go')

      // 2. Main switches to 'ollama', user did NOT touch t3-w1 -> t3-w1 follows to 'ollama'.
      picks.set('main', 'ollama')
      subscriptionsOf(ctx)!.followPick!('t3-w1', 'main')
      expect(picks.get('t3-w1')).toBe('ollama')

      // 3. User manually switches t3-w1 to 'go' (picked.by = 'user').
      picks.set('t3-w1', 'go')
      pickedBy.set('t3-w1', { by: 'user', at: Date.now() })

      // 4. Subsequent followPick calls (even via fresh subscriptionsOf(ctx)!) MUST NOT overwrite t3-w1!
      picks.set('main', 'ollama')
      subscriptionsOf(ctx)!.followPick!('t3-w1', 'main')
      expect(picks.get('t3-w1')).toBe('go')

      // 5. Even on 0.2.17 legacy Flash (NO `picked` metadata at all!): user changing t3-w2 is still detected and preserved!
      includePickedMeta = false
      picks.set('main', 'go')
      subscriptionsOf(ctx)!.followPick!('t3-w2', 'main')
      expect(picks.get('t3-w2')).toBe('go')
      // User manually changes t3-w2 to 'ollama' without picked metadata.
      picks.set('t3-w2', 'ollama')
      subscriptionsOf(ctx)!.followPick!('t3-w2', 'main')
      expect(picks.get('t3-w2')).toBe('ollama')

      // 6. When main picks a payg route ('deepseek-api'), legacy followPick sets fresh work session to 'auto' (never payg).
      picks.set('main', 'deepseek-api')
      subscriptionsOf(ctx)!.followPick!('t3-w3', 'main')
      expect(picks.get('t3-w3') ?? 'auto').toBe('auto')
      expect(pickCalls.some(c => c.value === 'deepseek-api')).toBe(false)
    } finally {
      await ctx.fiber.dispose()
    }
  })
})
