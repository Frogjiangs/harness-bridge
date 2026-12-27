/** N14 · 0.2.20: Bridge validates per-account remaining quota (`accounts`) field-by-field,
 * strips credential/key/URL/provider/model fields, and hides account names on read-only connections. */
import type { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { installLiveDesktop } from '../../../src/live-desktop.ts'
import { liveRoute, SUBSCRIPTIONS_SERVICE, subscriptionsOf } from '../../../src/live-service.ts'
import { DesktopClient } from '../../../src/desktop-client.ts'
import { JobStore } from '../../../src/store.ts'
import { openLiveHost, type LiveHost } from '../agent/live-fixture.ts'

const T0 = Date.UTC(2026, 11, 16, 18, 0, 0)
const cleanups: Array<() => unknown> = []
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.()
})

const rawAccount = (over: Record<string, unknown> = {}) => ({
  route: 'go',
  group: 'go-main',
  label: '主账号 Go',
  meter: {
    eligible: true,
    checkedAt: T0,
    windows: [{ key: 'rolling', percent: 35, resetsAt: new Date(T0 + 3_600_000).toISOString(), status: 'ok' }],
  },
  limit: 2,
  limitSource: 'learned',
  inFlight: 1,
  usable: true,
  autoNext: true,
  // Private/forbidden fields that must NEVER pass through liveRoute:
  account: 'sha256:secret-credential-hash',
  providerRef: 'opencode-go-work',
  apiKey: 'sk-super-secret-key',
  baseURL: 'https://opencode.ai/inference/go/openai/v1',
  provider: 'opencode-go',
  model: 'flash-1214',
  ...over,
})

describe('liveRoute accounts validation & privacy', () => {
  it('validates accounts field-by-field, keeps only safe fields, and drops malformed/forbidden entries', () => {
    const out = liveRoute({
      apiVersion: 1,
      pick: 'auto',
      meters: {},
      accounts: [
        rawAccount(),
        rawAccount({
          route: 'go', group: 'go-sub', label: '备用 Go', limit: 3, limitSource: 'user',
          inFlight: 0, usable: false, autoNext: false,
          meter: { eligible: false, stale: true, checkedAt: T0 - 300_000, lastAttemptAt: T0, reason: 'TIMEOUT' },
        }),
        rawAccount({
          route: 'qwen-token-plan-cn', group: 'qwen-1', label: '通义主号', limit: 2, limitSource: 'default',
          inFlight: 0, usable: true, autoNext: undefined,
          meter: { eligible: true, checkedAt: T0, quotaUnknown: true },
        }),
        // Malformed / forbidden entries must be dropped:
        rawAccount({ route: 'official' }),
        rawAccount({ route: 'auto' }),
        rawAccount({ group: 'sk-secret-group' }),
        rawAccount({ limit: -1 }),
        rawAccount({ limitSource: 'guessed' }),
        rawAccount({ usable: 'yes' }),
        // Unsafe label (URL / secret / path) strips only label, keeping safe numeric/state facts:
        rawAccount({ group: 'go-badlabel', label: 'sk-leak123456', autoNext: undefined }),
        rawAccount({ group: 'go-urllabel', label: 'https://internal.example/key', autoNext: undefined }),
      ],
    })

    expect(out.accounts).toEqual([
      {
        route: 'go', group: 'go-main', label: '主账号 Go', limit: 2, limitSource: 'learned', inFlight: 1, usable: true, autoNext: true,
        meter: { eligible: true, checkedAt: T0, windows: [{ key: 'rolling', percent: 35, resetsAt: new Date(T0 + 3_600_000).toISOString(), status: 'ok' }] },
      },
      {
        route: 'go', group: 'go-sub', label: '备用 Go', limit: 3, limitSource: 'user', inFlight: 0, usable: false,
        meter: { eligible: false, stale: true, checkedAt: T0 - 300_000, lastAttemptAt: T0, reason: 'TIMEOUT' },
      },
      {
        route: 'qwen-token-plan-cn', group: 'qwen-1', label: '通义主号', limit: 2, limitSource: 'default', inFlight: 0, usable: true,
        meter: { eligible: true, checkedAt: T0, quotaUnknown: true },
      },
      {
        route: 'go', group: 'go-badlabel', limit: 2, limitSource: 'learned', inFlight: 1, usable: true,
        meter: { eligible: true, checkedAt: T0, windows: [{ key: 'rolling', percent: 35, resetsAt: new Date(T0 + 3_600_000).toISOString(), status: 'ok' }] },
      },
      {
        route: 'go', group: 'go-urllabel', limit: 2, limitSource: 'learned', inFlight: 1, usable: true,
        meter: { eligible: true, checkedAt: T0, windows: [{ key: 'rolling', percent: 35, resetsAt: new Date(T0 + 3_600_000).toISOString(), status: 'ok' }] },
      },
    ])

    const text = JSON.stringify(out)
    for (const secret of ['secret-credential-hash', 'opencode-go-work', 'sk-super-secret-key', 'https://', 'sk-leak123456', 'internal.example']) {
      expect(text).not.toContain(secret)
    }
  })

  it('omits account labels when readOnly:true and ignores accounts from legacy protocol 0 views', () => {
    const readOnly = liveRoute({ apiVersion: 1, pick: 'auto', meters: {}, accounts: [rawAccount()] }, { readOnly: true })
    expect(readOnly.accounts).toHaveLength(1)
    expect(readOnly.accounts![0]).not.toHaveProperty('label')
    expect(JSON.stringify(readOnly)).not.toContain('主账号 Go')
    expect(readOnly.accounts![0]).toMatchObject({ route: 'go', group: 'account-1', limit: 2, inFlight: 1, usable: true, autoNext: true })

    // Legacy v0 Smart Flash view carries no accounts.
    const legacy = liveRoute({ pick: 'auto', meters: {}, accounts: [rawAccount()] })
    expect(legacy.accounts).toBeUndefined()

    // subscriptionsOf copies `accounts` from v1 project().
    const service = {
      apiVersion: 1,
      project: () => ({ pick: 'auto', meters: {}, accounts: [rawAccount()] }),
      pick: () => {},
      owns: () => false,
    }
    const port = subscriptionsOf({ get: () => service } as unknown as Context)!
    expect(liveRoute(port.view('s1')).accounts?.[0]?.label).toBe('主账号 Go')
  })
})

describe('live-desktop read-only vs write vs owner panel account visibility', () => {
  it('hides account labels from read-only peers while showing them to owner panel and write peers', async () => {
    const host: LiveHost = await openLiveHost({ panel: true })
    const db = new JobStore(':memory:')
    cleanups.push(async () => { await host.close(); db.close() })

    const svc = host.ctx.get(SUBSCRIPTIONS_SERVICE as never) as unknown as { project: (id: string) => unknown }
    const spy = vi.spyOn(svc, 'project').mockImplementation(() => ({
      pick: 'auto' as const,
      meters: { go: { eligible: true, checkedAt: T0, windows: [{ key: 'rolling', percent: 35, resetsAt: new Date(T0 + 3_600_000).toISOString(), status: 'ok' }] } },
      accounts: [
        rawAccount({ group: 'go-main', label: '老板私密账号名' }),
        rawAccount({ group: 'go-sub', label: '备用私密名', autoNext: undefined }),
      ],
    }))
    cleanups.push(() => spy.mockRestore())

    let installed!: ReturnType<typeof installLiveDesktop>
    await host.ctx.plugin({
      name: 'harness-bridge-live(0220)',
      inject: ['llm', 'sessions', 'agents', 'typert', 'typertGateway', 'connection'],
      apply(ctx) { installed = installLiveDesktop(ctx, db) },
    })
    await host.open('s-acct')
    const panel = (action: Parameters<typeof installed.control>[1] = { kind: 'read' }) => installed.control('s-acct', action)

    const enabled = await panel({ kind: 'enable', alias: 'n14-acct-test' })
    // 1. Owner panel (snapshot) sees account labels.
    const ownerAccounts = (enabled.route as { accounts?: Array<{ label?: string; group: string }> } | undefined)?.accounts
    expect(ownerAccounts?.map(a => a.label)).toEqual(['老板私密账号名', '备用私密名'])

    // 2. Read-only peer (allowSend: false) MUST NOT see account labels!
    const ro = new DesktopClient('subscription')
    cleanups.push(() => ro.close())
    await ro.handle({ kind: 'pair', alias: enabled.alias })
    let pendingId = ''
    while (!pendingId) { pendingId = (await panel()).pending?.id ?? ''; await new Promise(r => setTimeout(r, 20)) }
    await panel({ kind: 'pair', id: pendingId, accept: true, allowSend: false })
    while (!(await ro.handle({ kind: 'connection' }) as { paired: boolean }).paired) await new Promise(r => setTimeout(r, 20))

    const roRoute = await ro.handle({ kind: 'route' }) as { accounts?: Array<{ label?: string; group: string; limit: number }> }
    expect(roRoute.accounts).toHaveLength(2)
    expect(roRoute.accounts!.every(a => a.label === undefined)).toBe(true)
    expect(JSON.stringify(roRoute)).not.toContain('老板私密账号名')
    expect(JSON.stringify(roRoute)).not.toContain('备用私密名')
    expect(roRoute.accounts![0]).toMatchObject({ group: 'account-1', limit: 2 })

    // 3. Disconnect and re-pair with write permission (allowSend: true): labels visible.
    await panel({ kind: 'disconnect' })
    const rw = new DesktopClient('subscription')
    cleanups.push(() => rw.close())
    await rw.handle({ kind: 'pair', alias: enabled.alias })
    pendingId = ''
    while (!pendingId) { pendingId = (await panel()).pending?.id ?? ''; await new Promise(r => setTimeout(r, 20)) }
    await panel({ kind: 'pair', id: pendingId, accept: true, allowSend: true })
    while (!(await rw.handle({ kind: 'connection' }) as { paired: boolean }).paired) await new Promise(r => setTimeout(r, 20))

    const rwRoute = await rw.handle({ kind: 'route' }) as { accounts?: Array<{ label?: string; group: string }> }
    expect(rwRoute.accounts?.map(a => a.label)).toEqual(['老板私密账号名', '备用私密名'])
  })
})
