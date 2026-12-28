/**
 * A06 end to end, the way a doctor or T3 reaches it: an MCP client over stdio
 * to the real desktop connector entry (src/subscription-cli.ts), and to an
 * esbuild bundle of it built like scripts/build-connector.mjs into a temp
 * directory. DSH_HOME is a temp home; the only listener is the test's own
 * stand-in host, and the test is the owner approving its one pairing.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/client'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'
import { build } from 'esbuild'
import { BRIDGE_ACTIVATION, NEXT, type Diagnostics } from '../../../src/health-report.ts'
import { listenLocal } from '../../../src/local-link.ts'
import { devicePipe, enrollDevice, forgetDevice, loadDevice } from '../../../src/remembered-device.ts'
import { bridgeRecord, deadPid, fakeLiveHost, liveHealth, percentile, tempHome } from './fake-host.ts'

const ROOT = fileURLToPath(new URL('../../../', import.meta.url))
const ENTRY = join(ROOT, 'src', 'subscription-cli.ts')
type Reply = Record<string, unknown> & { diagnostics: Diagnostics }

const cleanup: Array<() => unknown> = []
afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step()
})

/** Start the connector as T3 would, with only DSH_HOME set beyond the MCP SDK's safe default environment. */
async function connector(home: string, program: { args: string[] }) {
  const transport = new StdioClientTransport({
    command: process.execPath, args: program.args, cwd: ROOT, env: { DSH_HOME: home, HB_LANG: 'zh' }, stderr: 'pipe',
  })
  const client = new Client({ name: 'r6-health-e2e', version: '0.0.0' }, { versionNegotiation: { mode: 'legacy' } })
  await client.connect(transport, { timeout: 20_000 })
  cleanup.push(() => client.close())
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const result = await client.callTool({ name, arguments: args }, { timeout: 25_000 }) as { isError?: boolean; content: Array<{ text: string }> }
    return { isError: result.isError === true, value: JSON.parse(result.content[0]!.text) as Reply }
  }
  return { client, call }
}

const source = { args: ['--experimental-transform-types', '--disable-warning=ExperimentalWarning', ENTRY] }

describe('bridge_health over MCP', () => {
  it('only the opted-in workspace inherits remembered mode from shared project settings',async()=>{
    const home=tempHome()
    cleanup.push(()=>home.remove())
    const start=async(root:string)=> {
      const peer=await connector(home.home,{args:[...source.args,'--remembered','--workspace',root]})
      return (await peer.call('bridge_connection')).value
    }
    expect(await start(ROOT)).toMatchObject({remembered:false,paired:false})
    expect(await start(join(ROOT,'..','unrelated'))).not.toHaveProperty('remembered')
    expect(await start(ROOT.replace(/[\\/]$/,'')+'-other')).not.toHaveProperty('remembered')
  })
  it('source entry: same tool, old fields, diagnostics from records, peer, loss', async () => {
    const home = tempHome()
    cleanup.push(() => home.remove())
    const { client, call } = await connector(home.home, source)
    const tools = (await client.listTools()).tools.map(tool => tool.name)
    expect(tools).toContain('bridge_health')
    expect(tools.length).toBeGreaterThanOrEqual(10)

    // No record anywhere: the client's own state, the old router field and an honest "unknown".
    let health = await call('bridge_health')
    expect(health.isError).toBe(false)
    expect(health.value).toMatchObject({ target: 'desktop', paired: false, pending: false, simulation: false, mode: 'subscription', allowSend: false,
      router: { host: 'not-confirmed' } })
    expect(health.value.diagnostics).toEqual({ state: 'unknown', next: NEXT.noRecord })

    // A live A01 record (this test process stands in for the DSH host's pid).
    home.bridge(bridgeRecord(process.pid))
    health = await call('bridge_health')
    expect(health.value.diagnostics).toEqual({ state: 'loaded', next: NEXT.loaded, version: '0.3.0-r6', flashAvailable: true,
      capabilities: [{ id: 'smart-flash.subscriptions', available: true, version: '0.2.1' }, { id: 'dsh.sessions', available: true }] })

    home.bridge(bridgeRecord(process.pid, 'ready', { flashAvailable: false }))
    health = await call('bridge_health')
    expect(health.isError).toBe(false)
    expect(health.value.diagnostics).toMatchObject({ state: 'loaded', flashAvailable: false, next: NEXT.loadedWithoutFlash })
    expect(health.value.diagnostics.next).not.toContain('bridge_pair')

    // A stale one: its process is gone, so the host is down, not online.
    home.bridge(bridgeRecord(await deadPid()))
    expect((await call('bridge_health')).value.diagnostics).toEqual({ state: 'unavailable', next: NEXT.hostExited })

    // Pair once, explicitly; the stand-in host approves as the owner would.
    home.bridge(bridgeRecord(process.pid))
    const host = await fakeLiveHost({ write: true })
    cleanup.push(() => host.close())
    const pairing = await call('bridge_pair', { alias: host.alias })
    expect(pairing.value.code).toMatch(/^\d{6}$/)
    await expect.poll(async () => (await call('bridge_connection')).value.paired, { timeout: 10_000 }).toBe(true)

    host.received.length = 0
    health = await call('bridge_health')
    expect(health.isError).toBe(false)
    expect(health.value).toEqual({ ...liveHealth(true), parallel: { enabled: false, max: 0, running: 0, queued: 0, supported: false },
      router: { host: 'not-confirmed' },
      diagnostics: { state: 'ready', next: NEXT.ready, version: '0.3.0-r6', flashAvailable: true,
        capabilities: [{ id: 'smart-flash.subscriptions', available: true, version: '0.2.1' }, { id: 'dsh.sessions', available: true }] } })
    expect(host.received).toEqual(['health'])
    expect(JSON.stringify(health.value)).not.toContain(pairing.value.code as string)

    // Latency through MCP stdio, connector, link and host: 30 independent calls.
    const samples: number[] = []
    for (let i = 0; i < 30; i++) {
      const started = performance.now()
      const sample = await call('bridge_health')
      samples.push(performance.now() - started)
      expect(sample.value.diagnostics.state).toBe('ready')
    }
    const stats = { n: samples.length, p50: percentile(samples, 50), p95: percentile(samples, 95), max: Math.max(...samples) }
    console.log('[A06 MCP latency ms]', JSON.stringify(stats, (_k, v) => typeof v === 'number' ? Math.round(v * 100) / 100 : v))
    expect(stats.p95).toBeLessThan(300)
    expect(host.received.every(kind => kind === 'health')).toBe(true)

    // The 0.2.1 Desktop connector used this error shell when the health RPC timed out.
    const release = host.hold('health')
    const slow = await call('bridge_health').finally(release)
    expect(slow).toEqual({ isError: true, value: {
      // H10: one next step; the diagnosis's own text is the message.
      error: { code: 'bridge_command_failed', reason: 'E_LINK_TIMEOUT', message: NEXT.probeTimeout },
      diagnostics: { ...health.value.diagnostics, state: 'unknown', next: NEXT.probeTimeout },
    } })
    expect(await call('bridge_health')).toEqual(health)

    // The owner revokes: disconnected with a re-pair step, never an MCP error, never a new pairing.
    host.disconnect('revoked')
    await expect.poll(async () => (await call('bridge_health')).value.diagnostics.state, { timeout: 10_000 }).toBe('disconnected')
    health = await call('bridge_health')
    expect(health.isError).toBe(false)
    expect(health.value).toMatchObject({ paired: false, error: 'LINK_LOST', diagnostics: { state: 'disconnected', next: NEXT.revokedByOwner } })
    expect(host.pairings()).toBe(1)
  }, 90_000)

  it('--remembered: the remembered-device client behind the same diagnostics; no grant, no connection', async () => {
    const home = tempHome()
    cleanup.push(() => home.remove())
    home.bridge(bridgeRecord(process.pid))
    const { call } = await connector(home.home, { args: [...source.args, '--remembered'] })
    const health = await call('bridge_health')
    expect(health.isError).toBe(false)
    // The wrapper's own snapshot (it says `ready:false` itself) is read as a client state, not as a host answer.
    expect(health.value).toMatchObject({ target: 'desktop', simulation: false, mode: 'subscription', paired: false, remembered: false,
      ready: false, allowSend: false, router: { host: 'not-confirmed' } })
    expect(health.value.diagnostics).toMatchObject({ state: 'loaded', next: NEXT.rememberedRequired, version: '0.3.0-r6' })
    // The default mode is untouched by the flag's existence.
    const plain = await connector(home.home, source)
    expect((await plain.call('bridge_health')).value).toMatchObject({ paired: false, pending: false, diagnostics: { state: 'loaded' } })
    expect((await plain.call('bridge_health')).value).not.toHaveProperty('remembered')
  }, 90_000)

  it('--remembered connects without a code and can no longer pair or submit once its grant is removed', async () => {
    const home = tempHome()
    cleanup.push(() => home.remove())
    home.bridge(bridgeRecord(process.pid))
    const dir = join(home.home, ...BRIDGE_ACTIVATION.slice(0, -1))
    enrollDevice(dir, 'r6-health-fixture', true)
    const grant = loadDevice(dir)!
    const { call } = await connector(home.home, { args: [...source.args, '--remembered'] })
    expect(await call('bridge_health')).toMatchObject({ isError: false, value: { paired: false, remembered: true,
      diagnostics: { state: 'disconnected', next: NEXT.grantUnreachable } } })

    let approved = 0
    let probeFails = false
    const requests: string[] = []
    const host = await listenLocal({ name: devicePipe(grant), deviceKey: grant.key, onPair: async () => { approved++; return true },
      handle: async (_, body) => {
        requests.push((body as { kind: string }).kind)
        if (probeFails) throw Error('E_LINK_TIMEOUT')
        return liveHealth(true)
      } })
    cleanup.push(() => host.close())
    const ready = await call('bridge_health')
    expect(ready).toMatchObject({ isError: false, value: { remembered: true, paired: true, allowSend: true, diagnostics: { state: 'ready' } } })
    expect(ready.value).not.toHaveProperty('code')
    probeFails = true
    expect(await call('bridge_health')).toMatchObject({ isError: true, value: { error: { reason: 'E_LINK_TIMEOUT' },
      diagnostics: { state: 'unknown', next: NEXT.probeTimeout } } })
    probeFails = false

    forgetDevice(dir, grant)
    expect(await call('bridge_health')).toMatchObject({ isError: false, value: { remembered: false, paired: false, allowSend: false,
      diagnostics: { next: NEXT.rememberedRequired } } })
    for (const [tool, args] of [
      ['bridge_pair', { alias: 'r6-health-test' }],
      ['bridge_submit', { requestId: 'withdrawn', text: 'Do not send' }],
    ] as const) {
      expect(await call(tool, args)).toMatchObject({ isError: true, value: { error: { reason: 'PAIR_REQUIRED', message: NEXT.rememberedRequired } } })
    }
    expect(approved).toBe(1)
    expect(requests).toEqual(['health', 'health'])
  })

  it('a failed submit receipt points to list by requestId and does not send again', async () => {
    const home = tempHome()
    cleanup.push(() => home.remove())
    const requestId = 'lost-receipt'
    const job = { id: 'actual-job-id', requestId, simulation: false, state: 'completed' }
    const jobs: Array<typeof job> = []
    const host = await fakeLiveHost({ handle: body => {
      const command = body as { kind: string; requestId?: string }
      if (command.kind === 'submit' && command.requestId === requestId) {
        jobs.push(job)
        throw Error('E_LINK_TIMEOUT')
      }
      if (command.kind === 'list') return jobs
      throw Error('LOCAL_CONTROL_ONLY')
    } })
    cleanup.push(() => host.close())
    const { call } = await connector(home.home, source)
    await call('bridge_pair', { alias: host.alias })
    await expect.poll(async () => (await call('bridge_connection')).value.paired).toBe(true)
    const submit = await call('bridge_submit', { requestId, text: 'Fixture only' })
    expect(submit).toMatchObject({ isError: true, value: { error: { reason: 'E_LINK_TIMEOUT',
      message: expect.stringMatching(/bridge_list\(\{requestId\}\).*同一 requestId 和相同文本.*不要换新 requestId/) } } })
    expect(submit.value).not.toHaveProperty('id')
    expect(await call('bridge_list', { limit: 100 })).toEqual({ isError: false, value: [job] })
    expect(host.received.filter(kind => kind !== 'health' && kind !== 'identity')).toEqual(['submit', 'list'])
  })

  it('bundled entry: the connector built with esbuild serves the same diagnostics', async () => {
    const out = mkdtempSync(join(tmpdir(), 'r6-health-bundle-'))
    cleanup.push(() => rmSync(out, { recursive: true, force: true, maxRetries: 3 }))
    const outfile = join(out, 'dsh-bridge.mjs')
    await build({ entryPoints: [ENTRY], outfile, bundle: true, format: 'esm', platform: 'node', target: 'node24', charset: 'utf8',
      legalComments: 'inline', logLevel: 'silent', absWorkingDir: ROOT,
      banner: { js: "import { createRequire as __make } from 'node:module'; const require=__make(import.meta.url);" } })
    const home = tempHome()
    cleanup.push(() => home.remove())
    home.flash({ version: '0.8.0', pid: process.pid, at: Date.now(), mode: 'subscription', phase: 'panel', registered: true, panel: true, admitted: false })
    // Cold start: spawn the bundled connector, MCP handshake, first health answer.
    const started = performance.now()
    const { call } = await connector(home.home, { args: [outfile] })
    const health = await call('bridge_health')
    const cold = performance.now() - started
    console.log('[A06 cold start ms]', Math.round(cold))
    expect(cold).toBeLessThan(5000)
    expect(health.isError).toBe(false)
    expect(health.value).toMatchObject({ target: 'desktop', paired: false, router: { host: 'started', panelSeen: true, requestSeen: false },
      diagnostics: { state: 'unknown', next: NEXT.flashOnly, flashAvailable: true } })
  }, 90_000)
})
