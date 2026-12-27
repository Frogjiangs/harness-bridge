import { spawn } from 'node:child_process'
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { client, methods, ndJsonStream, type AnyMessage, type SessionNotification } from '@agentclientprotocol/sdk'

export const BUNDLE = fileURLToPath(new URL('../../lib/acp-host.js', import.meta.url))
const GUARD = new URL('./boundary-outbound.mjs', import.meta.url).href
export const LOST_REPLY = 'synthetic stdio loss after the agent wrote its prompt reply'
export const OTHER_ROUTE = ['deepseek-official', 'deepseek-v4-pro'] as const

interface HostOptions {
  state?: 'absolute' | 'absent' | 'relative'
  mcp?: 'reject'
}

function spawnBundle(cwd: string, home: string, scratch: string, stateDir: string, options: HostOptions) {
  const env: NodeJS.ProcessEnv = {
    HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home,
    XDG_CONFIG_HOME: home, XDG_DATA_HOME: home, XDG_STATE_HOME: home, XDG_CACHE_HOME: home,
    DSH_HOME: join(home, '.dsh'), DSH_AGENTS_HOME: join(home, '.agents'),
    TMPDIR: scratch, TEMP: scratch, TMP: scratch,
    // Deliberate synthetic overrides; nothing is spread from the caller's env.
    DSH_PROVIDER: OTHER_ROUTE[0], DSH_MODEL: OTHER_ROUTE[1],
    DSH_ACP_PROVIDER: OTHER_ROUTE[0], DSH_ACP_MODEL: OTHER_ROUTE[1],
  }
  if (process.platform === 'win32') env.SystemRoot = process.env.SystemRoot
  if (options.state !== 'absent') env.HB_STATE_DIR = options.state === 'relative' ? 'relative-state' : stateDir
  if (options.mcp !== undefined) env.HB_ACP_MCP = options.mcp
  const child = spawn(process.execPath, ['--import', GUARD, BUNDLE], {
    cwd, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
  })

  const stdout: Buffer[] = []
  let stderr = ''
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk })
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(resolve => {
    child.once('error', error => { stderr += String(error) })
    child.once('close', (code, signal) => resolve({ code, signal }))
  })
  // The write callback reports EPIPE to ACP; the stream also emits 'error'.
  child.stdin.on('error', () => {})

  let pairNextFrames = false
  let firstFrame: Uint8Array | undefined
  const toChild = new WritableStream<Uint8Array>({
    write(chunk) {
      // Two ordinary v1 NDJSON requests, in one pipe write (not a JSON-RPC batch).
      if (pairNextFrames && firstFrame === undefined) { firstFrame = chunk; return }
      const bytes = firstFrame === undefined ? chunk : Buffer.concat([firstFrame, chunk])
      firstFrame = undefined
      pairNextFrames = false
      return new Promise<void>((resolve, reject) => {
        child.stdin.write(bytes, error => { if (error) reject(error); else resolve() })
      })
    },
  })
  const fromChild = Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>
  child.stdout.on('data', (chunk: Buffer) => { stdout.push(chunk) })
  const stream = ndJsonStream(toChild, fromChild)
  let losePromptReply = false
  let lostReply: unknown
  const readable = stream.readable.pipeThrough(new TransformStream<AnyMessage, AnyMessage>({
    transform(message, controller) {
      if (losePromptReply && 'result' in message && typeof message.result === 'object'
          && message.result !== null && 'stopReason' in message.result) {
        lostReply = message.result
        controller.error(new Error(LOST_REPLY))
        return
      }
      controller.enqueue(message)
    },
  }))
  const updates: SessionNotification[] = []
  const connection = client()
    .onNotification(methods.client.session.update, ({ params }) => { updates.push(params) })
    .onRequest(methods.client.session.requestPermission, () => ({ outcome: { outcome: 'cancelled' } }))
    .connect({ ...stream, readable })

  let finishing: Promise<Awaited<typeof exited>> | undefined
  function finish() {
    return finishing ??= (async () => {
      child.stdin.end()
      const timer = setTimeout(() => child.kill(), 6_000)
      try {
        const status = await exited
        if (stderr.includes('[boundary-outbound]')) throw new Error(stderr)
        return status
      } finally {
        clearTimeout(timer)
      }
    })()
  }

  return {
    agent: connection.agent,
    updates,
    stdout: () => Buffer.concat(stdout).toString('utf8'),
    stderr: () => stderr,
    finish,
    pairNextRequests() { pairNextFrames = true },
    loseNextPromptReply() { losePromptReply = true },
    get lostReply() { return lostReply },
  }
}

export async function boundaryWorkspace() {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'hb-acp-boundary-'))
  const cwd = join(root, 'workspace')
  const subdir = join(cwd, 'subdirectory')
  const home = join(root, 'home')
  const scratch = join(root, 'tmp')
  const stateDir = join(root, 'state')
  const sibling = join(root, 'other-workspace')
  await Promise.all([subdir, home, scratch, sibling].map(path => mkdir(path, { recursive: true })))
  const hosts: ReturnType<typeof spawnBundle>[] = []
  return {
    cwd, subdir, home, stateDir, sibling,
    launch(options: HostOptions = {}) {
      const host = spawnBundle(cwd, home, scratch, stateDir, options)
      hosts.push(host)
      return host
    },
    async close() {
      const stopped = await Promise.allSettled(hosts.map(host => host.finish()))
      await rm(root, { recursive: true, force: true })
      for (const result of stopped) if (result.status === 'rejected') throw result.reason
    },
  }
}
