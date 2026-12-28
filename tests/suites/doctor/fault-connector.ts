import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { McpServer } from '@modelcontextprotocol/server'
import { serveStdio } from '@modelcontextprotocol/server/stdio'
import { serveMcp } from '../../../src/mcp.ts'
import { createDesktopHealth, HealthProbeError } from '../../../src/health-report.ts'

const scenario = readFileSync(join(process.env.DSH_HOME!, 'scenario'), 'utf8')
if (scenario === 'exit-initialize') {
  process.stdin.once('data', () => { console.error('private-startup-text'); process.exit(1) })
} else if (scenario === 'silent-initialize') {
  process.stdin.resume() // Keep the pipe open without replying until the client closes it.
} else if (scenario === 'missing-tools' || scenario === 'silent-tools') {
  serveStdio(() => {
    const server = new McpServer({ name: 'dsh-bridge', version: '0.2.1' })
    server.registerTool('bridge_health', { description: 'fixture' }, async () => ({ content: [] }))
    if (scenario === 'silent-tools') server.server.setRequestHandler('tools/list', () => new Promise<never>(() => {}))
    return server
  })
} else if (scenario === 'node-mode') {
  if (process.env.ELECTRON_RUN_AS_NODE !== '1') throw Error('NODE_MODE_NOT_FORWARDED')
  await serveMcp(async () => ({ target: 'desktop', mode: 'subscription', simulation: false,
    paired: false, pending: false, allowSend: false }), () => {}, true)
} else {
  const probeError = createDesktopHealth({
    async handle() { throw Object.assign(new Error('private-upstream-message'),
      { code: scenario === 'probe-journal' ? 'JOURNAL_BUSY' : scenario === 'probe-timeout' ? 'E_LINK_TIMEOUT' : 'E_LINK_REVOKED' }) },
  })
  await serveMcp(async command => {
    const connection = { target: 'desktop', mode: 'subscription', simulation: false, paired: true, pending: false, allowSend: false }
    if (scenario.startsWith('main-')) {
      const grant = { ...connection, remembered: true, allowSend: true }
      if (command.kind === 'connection') return { ...grant, allowSend: scenario !== 'main-read-only' }
      if (command.kind !== 'health') throw Error('UNEXPECTED_TOOL')
      const reply = { ...grant, subscriptionOnly: true, ready: true, write: true, canSendNow: false, flashAvailable: true,
        sessionState: scenario === 'main-review' ? 'review-required' : 'busy',
        bridgeVersion: scenario === 'main-review' ? '0.2.24' : '0.2.25', parallel: { enabled: true, max: 1 } }
      if (scenario === 'main-unknown') return { ...reply, diagnostics: { state: 'ready', next: 'private-upstream-message' } }
      const health = createDesktopHealth({ async handle() { return reply } },
        { rememberedMode: process.argv.includes('--remembered'), connectorVersion: '0.2.25' })
      return health()
    }
    if (command.kind === 'connection' && scenario === 'probe-journal')
      return { ...connection, remembered: true, paired: false, error: 'JOURNAL_BUSY' }
    if (command.kind === 'connection') return connection
    if (command.kind === 'health' && scenario.startsWith('probe-')) return probeError()
    if (command.kind === 'health') return scenario === 'simulated'
      ? { ...connection, simulation: true, ready: true, write: false }
      : { ...connection, ready: true } // Deliberately missing write.
    throw Error('UNEXPECTED_TOOL')
  }, () => {}, true, { healthError: cause => cause instanceof HealthProbeError ? cause : undefined })
}
