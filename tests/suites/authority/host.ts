/**
 * B04 test host: a real Node 24 child process (run with --experimental-transform-types) holding
 * the product's remembered DeviceBinding behind the product's device-keyed local link, the way a
 * local deployment would. It is a harness, not desktop.ts: it applies only what the binding API
 * decides (accept() at pairing, authorize() -> write flag on every frame) and appends a ledger of
 * every pairing, received frame, refusal and accepted send, so the parent can count actual sends.
 * Ledger entries never hold task text, keys or session ids.
 */
import {appendFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {resolve, sep} from 'node:path'
import type {Context} from '@deepseek-ai/cordis'
import {assertCommand} from '../../../src/commands.ts'
import {listenLocal, type LocalListener} from '../../../src/local-link.ts'
import {deviceDirectory} from '../../../src/remembered-device.ts'
import {rememberedBinding} from '../../../src/remembered-host.ts'

type Fault = 'exit' | 'throw' | 'hang' | 'revoke-peer'
type Options = {connection?: unknown; webServerHost?: string; pairDelayMs?: number; health?: Record<string, unknown>}
type Control = {t?: string; seq?: number; fault?: Fault; ms?: number}

const temp = resolve(tmpdir())
const inside = (path: string | undefined) => !!path && resolve(path).startsWith(temp + sep) && resolve(path).includes('hb-b04-')
const ledgerPath = process.env.HB_LEDGER as string
// Never run against anything but a temporary B04 home.
if (!inside(process.env.DSH_HOME) || !inside(ledgerPath) || !inside(deviceDirectory())) process.exit(3)

const write = (entry: Record<string, unknown>) =>
  appendFileSync(ledgerPath, JSON.stringify({...entry, pid: process.pid, at: Date.now()}) + '\n')
const say = (message: Record<string, unknown>, then?: () => void) => {
  if (process.send) process.send(message, undefined, {}, () => then?.())
  else then?.()
}
const safe = (value: unknown) => (typeof value === 'string' && /^[\w.:-]{1,100}$/.test(value) ? value : undefined)
const label = (body: unknown) => {
  const fields = body !== null && typeof body === 'object' ? (body as Record<string, unknown>) : {}
  return {kind: safe(fields.kind), requestId: safe(fields.requestId), id: safe(fields.id)}
}
const coded = (code: string) => Object.assign(new Error(code), {code})

const options = JSON.parse(process.env.HB_HOST_OPTIONS || '{}') as Options
const services: Record<string, unknown> = {
  connection: Object.hasOwn(options, 'connection') ? options.connection : {allowsRemoteAuthorities: false},
}
if (options.webServerHost !== undefined) services.webServer = {host: options.webServerHost}
const ctx = {get: (name: string) => services[name]} as unknown as Context

process.on('disconnect', () => process.exit(0)) // parent gone: never linger

const binding = rememberedBinding(ctx, deviceDirectory())
if (binding === undefined) {
  write({t: 'no-binding'})
  say({t: 'no-binding'}, () => process.exit(0))
} else {
  let nextFault: Fault | undefined
  let pairDelayMs = options.pairDelayMs ?? 0
  const jobs = new Map<string, {id: string; state: string}>()
  const listener: LocalListener | undefined = await listenLocal({
    name: binding.name,
    deviceKey: binding.key,
    onPair: async (peer) => {
      write({t: 'pair-asked'})
      if (pairDelayMs > 0) await new Promise((done) => setTimeout(done, pairDelayMs))
      const ok = binding.accept(peer.id)
      write({t: 'pair', ok})
      return ok
    },
    onDisconnect: (_id, reason) => write({t: 'disconnect', reason}),
    handle: async (peerId, body) => {
      const tag = label(body)
      write({t: 'recv', ...tag})
      let allowed: boolean
      try {
        allowed = binding.authorize(peerId)
      } catch (error) {
        write({t: 'refused', ...tag, why: (error as Error).message})
        throw error
      }
      assertCommand(body)
      switch (body.kind) {
        case 'health':
          return {target: 'desktop', simulation: false, subscriptionOnly: true, mode: 'subscription', write: allowed, ready: true, ...options.health}
        case 'submit': {
          if (!allowed) {
            write({t: 'refused', ...tag, why: 'READ_ONLY'})
            throw coded('READ_ONLY')
          }
          write({t: 'send', requestId: body.requestId})
          const job = {id: body.requestId, state: 'queued'}
          jobs.set(job.id, job)
          const fault = nextFault
          nextFault = undefined
          if (fault === 'exit') process.exit(17) // crash after the send was recorded, before any reply
          if (fault === 'throw') throw coded('HOST_FAILED')
          if (fault === 'revoke-peer') {
            listener?.disconnect(peerId, 'revoked')
            return new Promise(() => undefined)
          }
          if (fault === 'hang') return new Promise(() => undefined)
          return job
        }
        case 'status': {
          const job = body.id === undefined ? undefined : jobs.get(body.id)
          if (job === undefined) throw coded('UNKNOWN_JOB')
          return job
        }
        default:
          throw coded('NOT_IN_HARNESS')
      }
    },
  }).catch((error: unknown) => {
    // Another process already owns this device pipe: report it, never take it over.
    const code = (error as {code?: unknown}).code
    write({t: 'listen-failed', code})
    say({t: 'listen-failed', code}, () => process.exit(4))
    return undefined
  })

  if (listener !== undefined) process.on('message', (raw) => {
    const m = raw as Control
    const ack = (extra: Record<string, unknown> = {}) => say({t: 'ack', seq: m.seq, ...extra})
    switch (m.t) {
      case 'fault':
        nextFault = m.fault
        return ack()
      case 'pair-delay':
        pairDelayMs = m.ms ?? 0
        return ack()
      case 'revoke':
        binding.revoke()
        write({t: 'revoked'})
        return ack()
      case 'state':
        return ack({current: binding.current(), write: binding.write})
      case 'stop':
        void listener.close().then(() => {
          write({t: 'stopped'})
          say({t: 'ack', seq: m.seq}, () => process.exit(0))
        })
        return
      default:
        return ack({unknown: true})
    }
  })
  if (listener !== undefined) {
    write({t: 'listening', write: binding.write})
    say({t: 'ready'})
  }
}
