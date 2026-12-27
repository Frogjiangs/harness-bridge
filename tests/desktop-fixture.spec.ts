/** Self-check of the desktop fixture only; cross-channel Bridge tests live elsewhere. */
import { readFile } from 'node:fs/promises'
import { isAbsolute, join, relative } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { dshPath } from '@deepseek-ai/dsh-home-paths'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-session-store'
import type {} from '@deepseek-ai/dsh-typert-registry'
import { TypertRemoteService, type InvocationDescriptor, type RemoteResult } from '@deepseek-ai/dsh-typert-protocol'
import { describe, expect, it } from 'vitest'
import { ROUTES, SMART_MODEL, SMART_PROVIDER } from '../vendor/smart-flash/contracts.ts'
import { createDesktopFixture, type Studio } from './desktop-fixture.ts'

const probePackage = '@personal/harness-bridge-desktop-fixture-probe'
const probeNamespace = 'desktopFixtureProbe'
const asString = (value: unknown): string => {
  if (typeof value !== 'string' || value.length === 0) throw new TypeError('probe requires a sessionId')
  return value
}
const probeInvocation = {
  id: `${probePackage}#${probeNamespace}/whoami`,
  service: probeNamespace,
  namespace: probeNamespace,
  method: 'whoami',
  invocation: { kind: 'direct' },
  parameters: [{
    name: 'sessionId', wire: 'sessionId', source: 'json',
    codec: { mode: 'strict', typeSymbol: 'string', create: () => ({ parse: asString }) },
  }],
  result: { mode: 'strict', typeSymbol: `${probePackage}#Whoami`, create: () => ({ parse: (value: unknown) => value }) },
} satisfies InvocationDescriptor

type Whoami = { principal: string | null; live: boolean; root: boolean }
declare module '@deepseek-ai/cordis' {
  interface Context {
    'remote.desktopFixtureProbe': { whoami(sessionId: string): Promise<RemoteResult<Whoami>> }
  }
}

/** Test-only host endpoint: reports who called it and whether the session is live. */
class Probe extends TypertRemoteService {
  constructor(ctx: Context) { super(ctx, probeNamespace) }
  async whoami(sessionId: string): Promise<Whoami> {
    const session = this.ctx.sessions.get(SessionId(sessionId))
    return {
      principal: this.ctx.invocation?.peer.principal.kind ?? null,
      live: session !== undefined,
      root: session !== undefined && session.header.parentSession === undefined,
    }
  }
}

function installProbe(ctx: Context) {
  return ctx.plugin({
    name: 'desktop-fixture:probe',
    inject: ['typert', 'typertGateway', 'connection', 'sessions'],
    apply(c: Context) {
      new Probe(c)
      c.typert.register({
        package: probePackage, face: 'host', schemas: [],
        model: { services: [], events: [], objects: [] },
        invocations: [probeInvocation],
      })
    },
  })
}

async function callProbe(client: Context, sessionId: string): Promise<Whoami> {
  expect(client.remote.$host.isLoopback).toBe(true)
  await client.remote.$mount({ package: probePackage, descriptors: [probeInvocation] })
  const probe = client.get('remote.desktopFixtureProbe')
  if (probe === undefined) throw new Error('probe remote was not mounted')
  const result = await probe.whoami(sessionId)
  if (!result.ok) throw result.error
  return result.value
}

const inside = (parent: string, child: string) => {
  const rel = relative(parent, child)
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel)
}

describe('desktop fixture (rc.2 Cordis + AgentLoop + JSONL + Typert, local only)', () => {
  it('serves a live smart-flash/flash-1214 root session and answers one synthetic user message from the simulation', async () => {
    const outerHome = process.env.DSH_HOME
    const outerFetch = globalThis.fetch
    let seen: { ctx: Context; studio: Studio } | undefined
    const f = await createDesktopFixture(async (ctx, studio) => {
      seen = { ctx, studio }
      await installProbe(ctx)
    })
    try {
      // The install hook receives the very host and simulation the fixture returns.
      expect(seen?.ctx).toBe(f.host)
      expect(seen?.studio).toBe(f.studio)

      // Isolation: DSH home and working directory are private temp paths.
      const home = process.env.DSH_HOME
      expect(home).toBeDefined()
      expect(home).not.toBe(outerHome)
      expect(dshPath('state', 'probe')).toBe(join(home!, 'state', 'probe'))
      const cwd = f.agent.session.header.cwd
      expect(cwd).toBeDefined()
      expect(inside(process.cwd(), cwd!)).toBe(false)
      await expect(globalThis.fetch('https://example.invalid/')).rejects.toThrow('forbids network')

      // A real, active, local root session on the logical Smart Flash model.
      const id = SessionId(f.sessionId)
      expect(String(f.agent.session.id)).toBe(f.sessionId)
      expect(f.host.sessions.get(id)).toBe(f.agent.session)
      expect(f.agent.session.header.parentSession).toBeUndefined()
      expect(f.agent.options).toMatchObject({ provider: SMART_PROVIDER, model: SMART_MODEL })

      // Browser half via ctx.remote over the in-memory owner transport.
      await expect(callProbe(f.client, f.sessionId)).resolves.toEqual({ principal: 'owner', live: true, root: true })

      // One synthetic user message -> one simulated Smart Flash reply, no fetch.
      f.agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'desktop fixture synthetic request' }] }))
      await f.agent.whenIdle()
      const events = [...await f.agent.session.readEvents()]
      const replies = events.filter(event => event.type === 'assistant/message')
      expect(replies).toHaveLength(1)
      expect(JSON.stringify(replies[0])).toContain('隔离模拟')

      const view = f.studio.lookup(f.sessionId)?.view()
      expect(view).toBeDefined()
      expect(view!.log.length).toBeGreaterThan(0)
      expect(view!.log.every(entry => ROUTES.includes(entry.route))).toBe(true)
      expect(view!.log.some(entry => entry.route === 'official')).toBe(false)

      // JSONL checkpoint exists, and only inside the fixture's temp root (the policy flushes lazily).
      const snapshot = await f.host.sessionPersistence.stat(id)
      expect(snapshot?.location?.path).toBeDefined()
      expect(inside(process.cwd(), snapshot!.location!.path)).toBe(false)
      const types = (await readFile(snapshot!.location!.path, 'utf8')).trim().split('\n')
        .map(line => (JSON.parse(line) as { type: string }).type)
      expect(types[0]).toBe('session')
      expect(types.length).toBeGreaterThan(1)
    } finally {
      await f.close()
    }
    await f.close() // idempotent
    expect(process.env.DSH_HOME).toBe(outerHome)
    expect(globalThis.fetch).toBe(outerFetch)
  }, 30_000)

  it('tears everything down when the install hook fails', async () => {
    const outerHome = process.env.DSH_HOME
    const outerFetch = globalThis.fetch
    await expect(createDesktopFixture(() => { throw new Error('install refused') })).rejects.toThrow('install refused')
    expect(process.env.DSH_HOME).toBe(outerHome)
    expect(globalThis.fetch).toBe(outerFetch)
  }, 30_000)
})
