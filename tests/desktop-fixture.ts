/**
 * Reusable full-chain desktop fixture: a real DSH rc.2 Cordis host with the
 * production AgentLoop, JSONL persistence, the local Smart Flash routing
 * simulation and a Typert gateway, plus a browser-side client Context whose
 * `ctx.remote` reaches the host through an in-memory local-owner transport.
 *
 * Nothing here opens a socket, reads the user's DSH home, touches the user's
 * working directory or uses credentials: DSH_HOME and the session cwd point at a
 * private temp directory, global `fetch` is blocked while a fixture is open,
 * and the only model endpoints are the simulated `sf-mock-*` routes.
 *
 * DSH_HOME and `fetch` are process-wide: keep fixtures in one test file
 * sequential (the default) and always await `close()`.
 */
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import type { Agent, AgentHandle } from '@deepseek-ai/dsh-agent'
import {
  mountAgentLoopTestDependencies, mountAgentLoopTestHarness, provideWorkingDirectoryFixture,
} from '@deepseek-ai/dsh-agent-loop-testkit'
import TypertGateway from '@deepseek-ai/dsh-api-gateway'
import * as clientGateway from '@deepseek-ai/dsh-api-gateway/client'
import RemoteAccess from '@deepseek-ai/dsh-api-remote-access'
import type {} from '@deepseek-ai/dsh-api-remotes/client'
import { apply as installHostConnection, type HostConnectionHandle } from '@deepseek-ai/dsh-client-connection'
import { installConnection } from '@deepseek-ai/dsh-client-connection/client'
import { SessionId } from '@deepseek-ai/dsh-session'
import * as CheckpointPolicy from '@deepseek-ai/dsh-session-checkpoint-policy'
import * as JsonlPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import TypertRegistry from '@deepseek-ai/dsh-typert-registry'
import { SMART_MODEL, SMART_PROVIDER } from '../vendor/smart-flash/contracts.ts'
import { installSimulation } from '../vendor/smart-flash/host.ts'
import { Ledger } from '../vendor/smart-flash/ledger-store.ts'

export type Studio = ReturnType<typeof installSimulation>
export type DesktopInstall = (ctx: Context, studio: Studio) => void | Promise<void>

export interface DesktopFixture {
  /** Host Cordis root: AgentLoop, sessions, JSONL, simulation, Typert gateway. */
  host: Context
  /** Browser-half plugin Context with `remote` injected (local owner, in memory). */
  client: Context
  /** Return value of `installSimulation` for the host. */
  studio: Studio
  /** Production Agent of the active smart-flash/flash-1214 root session. */
  agent: Agent
  sessionId: string
  close: () => Promise<void>
}

let networkGuards = 0
let realFetch: typeof globalThis.fetch | undefined

/** Any `fetch` while a fixture is open is a test failure, never a request. */
function blockNetwork(): () => void {
  if (networkGuards++ === 0) {
    realFetch = globalThis.fetch
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = input instanceof Request ? input.url : String(input)
      throw new TypeError(`desktop fixture forbids network access (${url})`)
    }) as typeof globalThis.fetch
  }
  let released = false
  return () => {
    if (released) return
    released = true
    if (--networkGuards === 0 && realFetch !== undefined) {
      globalThis.fetch = realFetch
      realFetch = undefined
    }
  }
}

/** Point DSH_HOME at the fixture and return a restore function. */
function isolateHome(home: string): () => void {
  const had = Object.hasOwn(process.env, 'DSH_HOME')
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = home
  return () => {
    if (had && previous !== undefined) process.env.DSH_HOME = previous
    else delete process.env.DSH_HOME
  }
}

type Bundle = { installBundle: (ctx: Context) => Promise<void> }
export function createDesktopFixture(install: DesktopInstall): Promise<DesktopFixture>
export function createDesktopFixture(install: Bundle): Promise<Omit<DesktopFixture,'studio'>>
export async function createDesktopFixture(install: DesktopInstall | Bundle): Promise<Omit<DesktopFixture,'studio'> & {studio?:Studio}> {
  const root = await mkdtemp(join(tmpdir(), 'harness-bridge-desktop-'))
  const home = join(root, 'dsh-home')
  const work = join(root, 'work')
  const sessionsDir = join(root, 'sessions')
  await Promise.all([home, work, sessionsDir].map(dir => mkdir(dir, { recursive: true })))

  const restoreHome = isolateHome(home)
  const releaseNetwork = blockNetwork()
  const host = new Context()
  const client = new Context()
  const ledger = new Ledger(':memory:')
  let handle: AgentHandle | undefined
  let closing: Promise<void> | undefined

  async function teardown(): Promise<void> {
    const steps: Array<() => unknown> = [
      () => handle?.dispose(),
      () => client.fiber.dispose(),
      () => host.fiber.dispose(),
      () => ledger.close(),
      () => rm(root, { recursive: true, force: true, maxRetries: 3 }),
    ]
    const errors: unknown[] = []
    for (const step of steps) {
      try { await step() } catch (error) { errors.push(error) }
    }
    releaseNetwork()
    restoreHome()
    if (errors.length === 1) throw errors[0]
    if (errors.length > 1) throw new AggregateError(errors, 'desktop fixture teardown failed')
  }
  const close = () => (closing ??= teardown())

  try {
    // Host: real persistence + AgentLoop prerequisites, isolated paths only.
    await host.plugin(JsonlPersistence, { root: sessionsDir, compression: 'none' })
    await mountAgentLoopTestDependencies(host, {
      systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false, persona: '' },
    })
    provideWorkingDirectoryFixture(host, work)
    await host.plugin(CheckpointPolicy)

    // Host half of the local-owner Typert channel.
    await host.plugin(TypertRegistry)
    await host.plugin((ctx: Context) => installHostConnection(ctx, { trustedHosts: [], maxRequestBodyBytes: 1024 * 1024 }))
    await host.plugin(RemoteAccess)
    await host.plugin(TypertGateway)

    // Local smart routing simulation (sf-mock-* routes + smart-flash/flash-1214 bridge).
    let studio: Studio | undefined
    if(typeof install==='function'){
      await host.plugin({
        name: 'desktop-fixture:smart-flash-simulation',
        inject: ['llm', 'sessions', 'sessionPersistence'],
        apply(ctx: Context) { studio = installSimulation(ctx, ledger) },
      })
      if (studio === undefined) throw new Error('smart-flash simulation did not install')
      await install(host, studio)
    } else {
      // The actual bundle must register its own adapters, ledger and owner RPC.
      await install.installBundle(host)
    }
    await mountAgentLoopTestHarness(host)

    // Browser half: ctx.remote over an in-memory owner transport (no GUI, no socket).
    const connection: HostConnectionHandle | undefined = host.get('connection')
    if (connection === undefined) throw new Error('host connection did not start')
    const api = connection.createSharedFetchHandler('/api')
    await client.plugin(TypertRegistry)
    await client.plugin((ctx: Context) => installConnection(ctx, {
      interactions: 'none',
      location: { hostname: '127.0.0.1' },
      transport: {
        fetch: async (input: URL | string, init: RequestInit) =>
          api.fetch(new Request(new URL(input, 'http://127.0.0.1/'), init), connection.browserPeer),
        openStream: async function* () {},
      },
    }))
    await client.plugin(clientGateway)
    const pane = client.plugin({ name: 'desktop-fixture:browser-pane', inject: ['remote'], apply() {} })
    await pane

    // A live local root session on the logical Smart Flash model.
    const sessionId = `desktop-${crypto.randomUUID()}`
    handle = await host.agents.create({
      sessionId: SessionId(sessionId),
      agentOptions: { provider: SMART_PROVIDER, model: SMART_MODEL },
      meta: { cwd: work },
    })
    return { host, client: pane.ctx, studio, agent: handle.agent, sessionId, close }
  } catch (error) {
    await close().catch(() => {})
    throw error
  }
}
