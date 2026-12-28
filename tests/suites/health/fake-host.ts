/**
 * A06 test fixtures. A stand-in for the live DSH host's local listener (same
 * named-pipe link, identity proof and health reply as desktop.ts gives a live
 * subscription peer) and a throwaway DSH home with activation records.
 *
 * Nothing here touches the user's DSH home, a real DSH process, a session, a
 * credential or the network: the listener has a random name of its own, the
 * home is a fresh temp directory, and the test itself plays the owner who
 * approves the one pairing a test asks for.
 */
import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { listenerIdentity } from '../../../src/identity.ts'
import { listenLocal, type LocalListener, type LocalLinkLimits } from '../../../src/local-link.ts'
import { BRIDGE_ACTIVATION, FLASH_ACTIVATION } from '../../../src/health-report.ts'

/** What desktop.ts answers a live subscription peer for `{kind:'health'}`. */
export function liveHealth(write: boolean) {
  return { simulation: false, ready: true, target: 'desktop', write, subscriptionOnly: true, mode: 'subscription' }
}

export type FakeHost = {
  alias: string
  /** Body kinds the host received, in order. */
  received: string[]
  /** Pairings the host was asked to approve. */
  pairings: () => number
  /** The approved peer, once there is one. */
  peer: () => string | undefined
  /** Replace the health answer (may throw or never settle). */
  answer: (health: () => unknown) => void
  /** Hold every request of `kind` until the returned release is called. */
  hold: (kind: string) => () => void
  disconnect: (reason?: 'revoked' | 'expired') => void
  close: () => Promise<void>
}

/**
 * Listen like a live desktop host with send permission `write`. Pairings are
 * approved (the test is the owner) unless `approve` is false.
 */
export async function fakeLiveHost(options: { write?: boolean; approve?: boolean; handle?: (body: unknown) => unknown;
  limits?: Partial<LocalLinkLimits> } = {}): Promise<FakeHost> {
  const identity = listenerIdentity('r6-health')
  const codes = new Map<string, string>()
  const received: string[] = []
  const held = new Map<string, Promise<void>>()
  let health: () => unknown = () => liveHealth(options.write ?? true)
  let pairings = 0
  let peer: string | undefined
  const listener: LocalListener = await listenLocal({
    name: identity.alias,
    onPair: async ({ id, code }) => {
      pairings++
      codes.set(id, code)
      if (options.approve === false) return false
      peer = id
      return true
    },
    handle: async (from, body) => {
      const message = body as { kind?: unknown; nonce?: unknown }
      const kind = String(message?.kind)
      received.push(kind)
      await held.get(kind)
      if (kind === 'identity' && typeof message.nonce === 'string') return identity.prove(message.nonce, codes.get(from) ?? '')
      if (kind === 'health') return health()
      if (options.handle) return options.handle(body)
      throw Error('LOCAL_CONTROL_ONLY')
    },
    onDisconnect: id => { if (peer === id) peer = undefined },
  }, options.limits)
  return {
    alias: identity.alias,
    received,
    pairings: () => pairings,
    peer: () => peer,
    answer: next => { health = next },
    hold: kind => {
      const gate = Promise.withResolvers<void>()
      held.set(kind, gate.promise)
      return () => { held.delete(kind); gate.resolve() }
    },
    disconnect: reason => { if (peer !== undefined) listener.disconnect(peer, reason) },
    close: () => listener.close(),
  }
}

/** A fresh DSH home; `remove()` deletes it. */
export function tempHome() {
  const home = mkdtempSync(join(tmpdir(), 'r6-health-home-'))
  const write = (parts: readonly string[], value: unknown) => {
    const file = join(home, ...parts)
    mkdirSync(join(file, '..'), { recursive: true })
    writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value))
  }
  return {
    home,
    bridge: (value: unknown) => write(BRIDGE_ACTIVATION, value),
    flash: (value: unknown) => write(FLASH_ACTIVATION, value),
    clear: () => {
      rmSync(join(home, ...BRIDGE_ACTIVATION), { force: true })
      rmSync(join(home, ...FLASH_ACTIVATION), { force: true })
    },
    remove: () => rmSync(home, { recursive: true, force: true, maxRetries: 3 }),
  }
}

/** An A01 record as live-index.ts writes it. */
export function bridgeRecord(pid: number, phase: 'ready' | 'closed' = 'ready', extra: Record<string, unknown> = {}) {
  return {
    bridgeVersion: '0.3.0-r6',
    flashAvailable: true,
    capabilities: [
      { id: 'smart-flash.subscriptions', available: true, version: '0.2.1' },
      { id: 'dsh.sessions', available: true },
    ],
    pid, at: Date.now(), phase, ...extra,
  }
}

/** Smart Flash's record as its subscription entry writes it. */
export function flashRecord(pid: number, phase = 'ready') {
  return { version: '0.8.0', pid, at: Date.now(), mode: 'subscription', phase, registered: true, panel: phase === 'panel', admitted: false }
}

/** The pid of a process that has just exited. */
export async function deadPid(): Promise<number> {
  const child = spawn(process.execPath, ['-e', ''], { stdio: 'ignore', windowsHide: true })
  const pid = child.pid
  await new Promise<void>(resolve => child.once('exit', () => resolve()))
  if (pid === undefined) throw Error('no pid')
  return pid
}

/** Percentile of a sample, nearest rank. */
export function percentile(samples: readonly number[], p: number): number {
  const sorted = [...samples].sort((a, b) => a - b)
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)]!
}
