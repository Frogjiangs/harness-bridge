import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { mkdir, mkdtemp, readdir, realpath, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { AnyMessage, Stream } from '@agentclientprotocol/sdk'
import { RpcPeer } from './acp-host-rpc.ts'

type Json = Record<string, any>
const ROOT = resolve(import.meta.dirname, '..')
/**
 * HB_ACP_HOST_LIB=1 checks the esbuild bundle at lib/acp-host.js (HB_ACP_HOST_ENTRY overrides
 * the bundle path); the default runs the TypeScript source.
 */
const ENTRY = process.env.HB_ACP_HOST_ENTRY !== undefined
  ? [resolve(process.env.HB_ACP_HOST_ENTRY)]
  : process.env.HB_ACP_HOST_LIB === '1'
    ? [join(ROOT, 'lib', 'acp-host.js')]
    : ['--experimental-transform-types', '--no-warnings', join(ROOT, 'src', 'acp-host.ts')]
const INIT = { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false } }
const say = (text: string) => [{ type: 'text', text }]

const cleanups: Array<() => Promise<unknown>> = []
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!().catch(() => undefined)
})

/** Minimal environment: no inherited credentials, proxies or user DSH paths. */
function baseEnv(extra: Record<string, string>): Record<string, string> {
  const keep = ['PATH', 'Path', 'SystemRoot', 'SYSTEMROOT', 'TEMP', 'TMP', 'WINDIR', 'ComSpec']
  const env: Record<string, string> = {}
  for (const key of keep) if (process.env[key] !== undefined) env[key] = process.env[key]!
  return { ...env, ...extra }
}

interface Host {
  child: ChildProcessWithoutNullStreams
  peer: RpcPeer
  nonJson: string[]
  stderr: () => string
  exit: Promise<number | null>
  /** End stdin like an ACP client disconnecting; resolves with the exit code. */
  finish: () => Promise<number | null>
}

function launch(workspace: string, env: Record<string, string>): Host {
  const child = spawn(process.execPath, ENTRY, { cwd: workspace, env: baseEnv(env), stdio: ['pipe', 'pipe', 'pipe'] })
  let stderr = ''
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk })
  const exit = new Promise<number | null>((done) => child.once('exit', code => done(code)))
  const nonJson: string[] = []
  let buffered = ''
  const readable = new ReadableStream<AnyMessage>({
    start(controller) {
      child.stdout.setEncoding('utf8')
      child.stdout.on('data', (chunk: string) => {
        buffered += chunk
        let newline: number
        while ((newline = buffered.indexOf('\n')) >= 0) {
          const line = buffered.slice(0, newline).trim()
          buffered = buffered.slice(newline + 1)
          if (line === '') continue
          try { controller.enqueue(JSON.parse(line) as AnyMessage) } catch { nonJson.push(line) }
        }
      })
      child.stdout.once('end', () => controller.close())
    },
  })
  const writable = new WritableStream<AnyMessage>({
    write: message => new Promise<void>((done, fail) => {
      child.stdin.write(`${JSON.stringify(message)}\n`, error => (error ? fail(error) : done()))
    }),
    close: () => { child.stdin.end() },
  })
  const stream: Stream = { readable, writable }
  const peer = new RpcPeer(stream)
  const finish = async (): Promise<number | null> => {
    await peer.close()
    return exit
  }
  cleanups.push(async () => {
    if (child.exitCode === null) child.kill()
    await exit
  })
  return { child, peer, nonJson, stderr: () => stderr, exit, finish }
}

async function dirs(): Promise<{ workspace: string; stateDir: string }> {
  // State and workspace are siblings. The ancestor rejection probe stays in this fixture, too.
  const root = await realpath(await mkdtemp(join(tmpdir(), 'hb-acp-cli-')))
  cleanups.push(() => rm(root, { recursive: true, force: true }))
  const workspace = join(root, 'workspace')
  const stateDir = join(root, 'workspace-state')
  await Promise.all([mkdir(workspace), mkdir(stateDir)])
  return { workspace, stateDir }
}

describe('node acp-host over real stdio', () => {
  it('serves initialize, session/new and a simulated prompt; restarts, lists, resumes and exits on EOF', async () => {
    const { workspace, stateDir } = await dirs()
    const first = launch(workspace, { HB_STATE_DIR: stateDir, DEEPSEEK_API_KEY: 'must-not-be-used' })
    const init = await first.peer.request<Json>('initialize', INIT)
    expect(init.agentInfo.name).toBe('deepseek-harness-acp')
    expect(init._meta['harness-bridge']).toMatchObject({ simulated: true, workspace })
    const { sessionId } = await first.peer.request<Json>('session/new', { cwd: workspace, mcpServers: [] })
    const answered = await first.peer.request<Json>('session/prompt', { sessionId, prompt: say('hello over stdio') })
    expect(answered.stopReason).toBe('end_turn')
    expect(first.peer.text(sessionId)).toContain('隔离模拟')
    expect(await first.finish()).toBe(0)
    expect(first.nonJson).toEqual([])
    expect(first.stderr()).toContain('dropped 1 credential-like environment variable(s)')

    const second = launch(workspace, { HB_STATE_DIR: stateDir })
    await second.peer.request('initialize', INIT)
    const listed = await second.peer.request<Json>('session/list', {})
    expect(listed.sessions).toEqual([{ sessionId, cwd: workspace }])
    await second.peer.request('session/resume', { sessionId, cwd: workspace, mcpServers: [] })
    const again = await second.peer.request<Json>('session/prompt', { sessionId, prompt: say('resumed') })
    expect(again.stopReason).toBe('end_turn')
    expect(second.peer.text(sessionId)).toContain('隔离模拟')
    expect(await second.finish()).toBe(0)
    expect(second.nonJson).toEqual([])
    expect(await readdir(workspace)).toEqual([])
  }, 60_000)

  it('refuses to start without an absolute HB_STATE_DIR', async () => {
    const { workspace } = await dirs()
    const missing = launch(workspace, {})
    expect(await missing.exit).toBe(1)
    expect(missing.stderr()).toContain('HB_STATE_DIR')
    const relative = launch(workspace, { HB_STATE_DIR: 'state' })
    expect(await relative.exit).toBe(1)
    expect(relative.stderr()).toContain('HB_STATE_DIR must be absolute')
  }, 30_000)

  it('rejects HB_STATE_DIR equal to, within, or containing the workspace before writing state', async () => {
    const { workspace } = await dirs()
    for (const stateDir of [workspace, join(workspace, 'new-state'), dirname(workspace)]) {
      const host = launch(workspace, { HB_STATE_DIR: stateDir })
      expect(await host.finish()).toBe(1)
      expect(host.stderr()).toMatch(/HB_STATE_DIR.*neither may contain the other/)
    }
    expect(await readdir(workspace)).toEqual([])
  }, 30_000)

  it('resolves a workspace alias before creating a missing state path', async () => {
    const { workspace, stateDir } = await dirs()
    const alias = join(stateDir, 'alias')
    await symlink(workspace, alias, process.platform === 'win32' ? 'junction' : 'dir')
    const host = launch(workspace, { HB_STATE_DIR: join(alias, 'not-created', 'state') })
    expect(await host.finish()).toBe(1)
    expect(host.stderr()).toMatch(/HB_STATE_DIR.*neither may contain the other/)
    expect(await readdir(workspace)).toEqual([])
  }, 30_000)
})
