// R6 / A03: only the subscription edition waits 10 minutes for the owner's pairing decision,
// on both sides; business requests keep their own short deadlines. Throwaway pipes and the DSH
// test fixture only.
import { randomUUID } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('../../../src/local-link.ts', async importOriginal => {
  const real = await importOriginal<typeof import('../../../src/local-link.ts')>()
  return { ...real, listenLocal: vi.fn(real.listenLocal), connectLocal: vi.fn(real.connectLocal) }
})

const { connectLocal, listenLocal } = await import('../../../src/local-link.ts')
const { DesktopClient, SUBSCRIPTION_PAIR_TIMEOUT_MS } = await import('../../../src/desktop-client.ts')
const { createDesktopHost, installDesktop, LIVE_PAIR_TIMEOUT_MS } = await import('../../../src/desktop.ts')
const { desktopAgent } = await import('../../../src/desktop-agent.ts')
const { listenerIdentity } = await import('../../../src/identity.ts')
const { JobStore } = await import('../../../src/store.ts')
const { parseView, request } = await import('../../../src/client/remote.ts')
const { createDesktopFixture } = await import('../../desktop-fixture.ts')

const cleanups: Array<() => unknown> = []
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.()
  vi.mocked(connectLocal).mockClear()
  vi.mocked(listenLocal).mockClear()
})
const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))
const unreachable = () => `nobody-${randomUUID().slice(0, 8)}-${'0'.repeat(24)}`

describe('pairing deadlines', () => {
  it('the subscription client waits 10 minutes for the owner; the simulation client keeps the link default', async () => {
    expect(SUBSCRIPTION_PAIR_TIMEOUT_MS).toBe(600_000)
    for (const [mode, expected] of [['subscription', 600_000], ['simulation', undefined]] as const) {
      const c = new DesktopClient(mode)
      cleanups.push(() => c.close())
      await c.handle({ kind: 'pair', alias: unreachable() })
      const options = vi.mocked(connectLocal).mock.lastCall?.[0]
      expect(options?.timeoutMs).toBe(expected)
    }
  })

  it('the live host waits 10 minutes for the owner; the simulation host keeps the link default', async () => {
    expect(LIVE_PAIR_TIMEOUT_MS).toBe(600_000)
    for (const live of [true, false]) {
      const db = new JobStore(':memory:')
      const f = await createDesktopFixture(async (host, studio) => {
        await host.plugin({
          inject: ['llm', 'agents', 'typert', 'typertGateway', 'connection', 'sessions'],
          apply(ctx) {
            if (!live) { installDesktop(ctx, studio, db); return }
            createDesktopHost(ctx, {
              agent: desktopAgent(ctx), live: true, scope: 'live:',
              route: async () => ({}), snapshot: async () => undefined,
            }, db)
          },
        })
      })
      try {
        parseView(await request(f.client, f.sessionId, { kind: 'enable', alias: 'a03-' + randomUUID().slice(0, 6) }), f.sessionId)
        const limits = vi.mocked(listenLocal).mock.lastCall?.[1]
        expect(limits?.pairTimeoutMs).toBe(live ? 600_000 : undefined)
      } finally {
        await f.close()
        db.close()
      }
    }
  })

  it('a paired subscription client keeps its short request deadlines', async () => {
    const identity = listenerIdentity('a03-deadline')
    let code = ''
    let slow = false
    const listener = await listenLocal({
      name: identity.alias,
      onPair: async peer => { code = peer.code; return true },
      async handle(_peer, body) {
        const msg = body as { kind?: string; nonce?: string }
        if (msg.kind === 'identity') return identity.prove(String(msg.nonce), code)
        if (slow) await sleep(4000)
        return { simulation: false, mode: 'subscription', target: 'desktop', ready: true, write: false }
      },
    })
    cleanups.push(() => listener.close())
    const c = new DesktopClient('subscription')
    cleanups.push(() => c.close())
    await c.handle({ kind: 'pair', alias: identity.alias })
    for (const end = Date.now() + 4000; !((await c.handle({ kind: 'connection' })) as { paired: boolean }).paired;) {
      if (Date.now() > end) throw Error('not paired')
      await sleep(10)
    }
    slow = true
    const started = Date.now()
    expect(await c.handle({ kind: 'connection' })).toMatchObject({ paired: true, check: 'E_LINK_TIMEOUT' })
    expect(Date.now() - started).toBeLessThan(3500) // the 2.5 s check deadline, not the 10-minute pairing one
  }, 20_000)
})
