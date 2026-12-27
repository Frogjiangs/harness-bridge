/**
 * A06 ↔ A01: the connector reads the activation record exactly where and as
 * the live bridge writes it (live-service.ts / live-index.ts). If A01 moves the
 * file or changes its fields, this fails here rather than in a user's doctor.
 */
import { afterEach, expect, it } from 'vitest'
import { ACTIVATION_DIR, ACTIVATION_FILE, parseActivation } from '../../../src/live-service.ts'
import { BRIDGE_ACTIVATION, defaultProbes, hostEvidence, type HostProbes } from '../../../src/health-report.ts'
import { bridgeRecord, tempHome } from './fake-host.ts'

const ALIVE = 4242
const probes: HostProbes = { alive: pid => pid === ALIVE, bootedAt: () => 0, read: defaultProbes.read }
const homes: Array<ReturnType<typeof tempHome>> = []
afterEach(() => { for (const h of homes.splice(0)) h.remove() })

it('reads the file A01 writes', () => {
  expect([...BRIDGE_ACTIVATION]).toEqual(['state', ...ACTIVATION_DIR, ACTIVATION_FILE])
})

it('reads every record A01 accepts as the same facts', () => {
  const h = tempHome()
  homes.push(h)
  const records = [
    bridgeRecord(ALIVE),
    bridgeRecord(ALIVE, 'ready', { flashAvailable: false, capabilities: [{ id: 'smart-flash.subscriptions', available: false }] }),
    bridgeRecord(ALIVE, 'ready', { bridgeVersion: 'dev', capabilities: [] }),
    bridgeRecord(ALIVE, 'closed'),
  ]
  for (const record of records) {
    const a01 = parseActivation(JSON.parse(JSON.stringify(record)))
    expect(a01, JSON.stringify(record)).toBeDefined()
    h.bridge(record)
    const read = hostEvidence(h.home, probes)
    if (a01!.phase === 'closed') {
      expect(read).toEqual({ status: 'closed', source: 'bridge', version: a01!.bridgeVersion })
    } else {
      expect(read).toEqual({ status: 'loaded', source: 'bridge', version: a01!.bridgeVersion, flashAvailable: a01!.flashAvailable, capabilities: a01!.capabilities })
    }
  }
})

it('never reads as loaded a record A01 rejects for its required fields', () => {
  const h = tempHome()
  homes.push(h)
  const rejected = [
    bridgeRecord(ALIVE, 'ready', { pid: 0 }),
    bridgeRecord(ALIVE, 'ready', { at: -1 }),
    bridgeRecord(ALIVE, 'ready', { phase: 'starting' }),
    bridgeRecord(ALIVE, 'ready', { bridgeVersion: '' }),
    bridgeRecord(ALIVE, 'ready', { flashAvailable: 1 }),
  ]
  for (const record of rejected) {
    expect(parseActivation(record), JSON.stringify(record)).toBeUndefined()
    h.bridge(record)
    expect(hostEvidence(h.home, probes).status, JSON.stringify(record)).toBe('unreadable')
  }
})
