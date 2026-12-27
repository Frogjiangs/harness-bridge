// Shared helpers for tests/acp-client*.spec.ts: start AcpClient against the local fake peer.
import { existsSync, mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { AcpClient } from '../../src/acp-client.ts'
import type { AcpClientOptions } from '../../src/acp-client.ts'

export const PEER = fileURLToPath(new URL('./acp-peer.mjs', import.meta.url))

/** The whole child environment. Windows node.exe wants SystemRoot; nothing else is passed. */
export const BASE_ENV: Record<string, string> = process.platform === 'win32'
  ? { SystemRoot: process.env['SystemRoot'] ?? process.env['SYSTEMROOT'] ?? 'C:\\Windows' }
  : {}

export interface PeerRun {
  client: AcpClient
  updates: Array<{ sessionId: string; update: Record<string, unknown> }>
  exits: Error[]
}

const live: AcpClient[] = []

export function tempDir(): string {
  return mkdtempSync(join(tmpdir(), 'acp-client-'))
}

export function startPeer(peerArgs: string[] = [], overrides: Partial<AcpClientOptions> = {}): PeerRun {
  // A shortened timeoutMs is meant for the request under test, not for node.exe starting on a busy
  // machine (often 300-500 ms): hold initialize until the peer process has started.
  if (overrides.timeoutMs !== undefined && overrides.onChild === undefined) {
    const at = peerArgs.indexOf('--spawn-log')
    const log = at >= 0 ? peerArgs[at + 1]! : join(tempDir(), 'spawns.log')
    if (at < 0) peerArgs = [...peerArgs, '--spawn-log', log]
    overrides = { ...overrides, onChild: () => holdUntil(() => spawnedPids(log).length > 0) }
  }
  const updates: PeerRun['updates'] = []
  const exits: Error[] = []
  const client = new AcpClient({
    command: process.execPath,
    args: [PEER, ...peerArgs],
    cwd: tmpdir(),
    env: { ...BASE_ENV },
    timeoutMs: 5_000,
    onUpdate: (sessionId, update) => {
      updates.push({ sessionId, update })
    },
    onExit: (error) => {
      exits.push(error)
    },
    ...overrides,
  })
  live.push(client)
  return { client, updates, exits }
}

export async function disposeAll(): Promise<void> {
  await Promise.all(live.splice(0).map((client) => client.dispose()))
}

export function spawnedPids(logFile: string): number[] {
  if (!existsSync(logFile)) return []
  return readFileSync(logFile, 'utf8').split('\n').filter(Boolean).map(Number)
}

/** Synchronous on purpose: onChild runs right before initialize is sent. */
function holdUntil(ready: () => boolean, capMs = 30_000): void {
  const cell = new Int32Array(new SharedArrayBuffer(4))
  const end = Date.now() + capMs
  while (!ready() && Date.now() < end) Atomics.wait(cell, 0, 0, 5)
}

export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}
