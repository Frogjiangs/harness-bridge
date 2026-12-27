/**
 * `node lib/acp-host.js` — a local ACP agent command (JSON-RPC over stdio) for T3.
 *
 * Serves the published dsh-acp rc.2 server with simulated Smart Flash inference
 * only. The workspace is the process root (`process.cwd()`); all state lives in
 * the absolute `HB_STATE_DIR`, outside the workspace and its ancestors. Stdout
 * carries ACP frames only; diagnostics go to stderr.
 */

import { Readable, Writable } from 'node:stream'
import { ndJsonStream } from '@agentclientprotocol/sdk'
import { resolveMcpPolicy, resolveStateDir, resolveWorkspace, startAcpRuntime } from './acp-runtime.ts'

/** Credentials never reach this process's providers; drop them before any plugin loads. */
const SECRET_ENV = /(?:API[_-]?KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|AUTH|COOKIE|SESSION[_-]?KEY|PRIVATE[_-]?KEY)/i

function scrubEnvironment(env: NodeJS.ProcessEnv = process.env): string[] {
  const removed: string[] = []
  for (const key of Object.keys(env)) {
    if (key.startsWith('HB_')) continue
    if (SECRET_ENV.test(key) || /^(?:HTTPS?|ALL|NO)_PROXY$/i.test(key)) {
      delete env[key]
      removed.push(key)
    }
  }
  return removed
}

/** Simulation only: refuse any outbound fetch from this process. */
function disableFetch(): void {
  const refuse = (): Promise<never> => Promise.reject(new Error('harness-bridge acp-host: network access is disabled'))
  Object.defineProperty(globalThis, 'fetch', { value: refuse, writable: false, configurable: false })
}

async function main(): Promise<void> {
  const log = (line: string): void => { process.stderr.write(`${line}\n`) }
  const removed = scrubEnvironment()
  disableFetch()
  const stateDir = resolveStateDir()
  const workspace = await resolveWorkspace()
  const mcp = resolveMcpPolicy()
  if (removed.length > 0) log(`acp-host: dropped ${removed.length} credential-like environment variable(s)`)

  const transport = ndJsonStream(
    Writable.toWeb(process.stdout) as WritableStream<Uint8Array>,
    Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>,
  )
  const runtime = await startAcpRuntime({ workspace, stateDir, transport, mcp, log })
  log(`acp-host: ready (simulated smart-flash/flash-1214) workspace=${workspace}`)

  let exiting = false
  const shutdown = (code: number): void => {
    if (exiting) return
    exiting = true
    const timer = setTimeout(() => process.exit(code), 5_000)
    timer.unref()
    runtime.close().then(
      () => process.exit(code),
      (error: unknown) => {
        log(`acp-host: shutdown failed: ${error instanceof Error ? error.stack ?? error.message : String(error)}`)
        process.exit(code === 0 ? 1 : code)
      },
    )
  }
  void runtime.ended.then(() => shutdown(0))
  process.once('SIGINT', () => shutdown(130))
  process.once('SIGTERM', () => shutdown(143))
  process.once('disconnect', () => shutdown(0))
}

main().catch((error: unknown) => {
  process.stderr.write(`acp-host: failed to start: ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`)
  process.exit(1)
})
