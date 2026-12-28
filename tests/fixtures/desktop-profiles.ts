import { Context } from '@deepseek-ai/cordis'
import { createDesktopHost, type DesktopPort } from '../../src/desktop.ts'
import type { JobStore } from '../../src/store.ts'

/** A real Desktop host serving the grants saved in `dir` over real local pipes. Only `run`, the model turn, is played. */
export async function openDesktop(dir: string, db: JobStore, run: DesktopPort['agent']['run']) {
  const ctx = new Context()
  const services = ctx as unknown as { provide(name: string, value: unknown): void }
  services.provide('connection', { allowsRemoteAuthorities: false })
  services.provide('typert', { register() {} })
  services.provide('typertGateway', { registerService() {}, register() {} })
  services.provide('sessions', { get: (id: string) => ({ id, header: { title: id } }) })
  services.provide('agents', { get: (id: string) => ({ id }), list: () => [] })
  const host = createDesktopHost(ctx, {
    live: true, scope: 'live:', snapshot: async () => undefined, route: async () => ({}),
    workerHost: () => ({
      modeOf: () => 'workspace-write', cwdOf: () => dir, setMode() {},
      async create() { throw Error('Unexpected worker') },
    }),
    agent: { inspect: () => ({ available: true, busy: false, provider: 'fixture', model: 'fixture' }), run },
  }, db, Date.now, dir, { connectorDir: dir })
  const close = async () => { await host.close(); await ctx.fiber.dispose() }
  try { await host.restored } catch (error) { await close(); throw error }
  return { host, close }
}
