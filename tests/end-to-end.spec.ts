import { access, mkdir, mkdtemp, readdir, readFile, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Client, type CallToolRequest, type CallToolResult } from '@modelcontextprotocol/client'
import { DEFAULT_INHERITED_ENV_VARS, StdioClientTransport } from '@modelcontextprotocol/client/stdio'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { installDesktop } from '../src/desktop.ts'
import { parseView, request, type PanelAction } from '../src/client/remote.ts'
import { TERMINAL, type Command } from '../src/protocol.ts'
import { JobStore, type JobEvent } from '../src/store.ts'
import { createDesktopFixture } from './desktop-fixture.ts'

const portable = process.env.HB_PORTABLE_HOME
const CLI = portable ? join(portable,'lib','cli.js') : fileURLToPath(new URL('../lib/cli.js', import.meta.url))
const ACP = portable ? join(portable,'lib','acp-host.js') : fileURLToPath(new URL('../lib/acp-host.js', import.meta.url))
type Tool = `bridge_${Command['kind']}`
type Args = CallToolRequest['params']['arguments']
type Receipt = {
  id: string; requestId: string; sessionId?: string; state: string
  result?: string; error?: string; updatedAt: number; simulation: boolean
}
type Connection = { target: string; alias?: string; code?: string; paired: boolean; pending: boolean; allowSend: boolean }
type Wait = { job: Receipt; cursor: number; events: JobEvent[] }

function body(result: CallToolResult): unknown {
  expect(result.content).toHaveLength(1)
  const block = result.content[0]
  if (block.type !== 'text') throw new Error(`unexpected tool result: ${block.type}`)
  return JSON.parse(block.text)
}

function startCli(root: string, state: string, home: string, target: 'acp' | 'desktop') {
  // The SDK merges its default inherited keys even when env is provided.
  // Replace all of those, apart from Windows system paths needed by Node.
  const env = {
    ...Object.fromEntries(DEFAULT_INHERITED_ENV_VARS.map(key => [key, ''])),
    HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home,
    XDG_CONFIG_HOME: home, XDG_DATA_HOME: home, XDG_CACHE_HOME: home, XDG_STATE_HOME: home,
    DSH_HOME: join(home, 'dsh'), DSH_AGENTS_HOME: join(home, 'agents'),
    TMP: home, TEMP: home, TMPDIR: home,
    ...(process.platform === 'win32' ? {
      SYSTEMROOT: process.env.SYSTEMROOT ?? '', WINDIR: process.env.WINDIR ?? '',
    } : {}),
  }
  const transport = new StdioClientTransport({
    command: portable ? join(portable,'node.exe') : process.execPath,
    args: [CLI, 'mcp', '--root', root, '--state', state, '--target', target, '--parallel', '2'],
    cwd: root, env, stderr: 'pipe',
  })
  const client = new Client({ name: 'bridge-system-test', version: '1.0.0' }, { versionNegotiation: { mode: 'legacy' } })
  const errors: Error[] = []
  client.onerror = error => errors.push(error)
  let stderr = ''
  transport.stderr?.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8') })
  const call = (name: Tool, args: Args = {}) => client.callTool({ name, arguments: args }, { timeout: 7_000 })
  return {
    async connect() {
      try { await client.connect(transport, { timeout: 7_000 }) }
      catch (cause) { throw new Error(`MCP child failed to connect: ${stderr}`, { cause }) }
    },
    async ask<T>(name: Tool, args?: Args): Promise<T> {
      const result = await call(name, args)
      const value = body(result)
      expect(result.isError, `${name}: ${JSON.stringify(value)}\n${stderr}`).not.toBe(true)
      return value as T
    },
    async denied(name: Tool, args?: Args) {
      const result = await call(name, args)
      expect(result.isError, name).toBe(true)
      expect(body(result)).toMatchObject({ error: { code: 'bridge_command_failed' } })
    },
    async close() {
      await client.close()
      expect(errors, stderr).toEqual([])
    },
  }
}

type Cli = ReturnType<typeof startCli>
type Submission = { requestId: string; text: string; sessionId?: string }

async function submit(cli: Cli, input: Submission) {
  const job = await cli.ask<Receipt>('bridge_submit', input)
  expect(job).toMatchObject({ state: 'queued', requestId: input.requestId, simulation: true })
  expect(job.id).toMatch(/^[a-z0-9-]+$/i)
  expect(job.result).toBeUndefined()
  return job
}

async function complete(cli: Cli, id: string): Promise<Receipt & { sessionId: string }> {
  let after = 0
  const deadline = Date.now() + 12_000
  do {
    const { job, cursor } = await cli.ask<Wait>('bridge_wait', { id, after, timeoutMs: 1_000 })
    expect(job.id).toBe(id)
    if (TERMINAL.has(job.state)) {
      expect(job, `job ${id}`).toMatchObject({ state: 'completed', simulation: true, sessionId: expect.any(String) })
      expect(job.result).toContain('隔离模拟')
      if (!job.sessionId) throw new Error(`completed job ${id} has no session`)
      return { ...job, sessionId: job.sessionId }
    }
    expect(cursor).toBeGreaterThanOrEqual(after)
    after = cursor
  } while (Date.now() < deadline)
  throw new Error(`job ${id} did not complete`)
}

/** Read the real ACP/DSH journal after MCP stdin closes and the ACP child flushes. */
async function journalPrompts(state: string) {
  type Row = { id?: string; type: string; data?: { content?: { text?: string }[] } }
  const root = join(state, 'acp', 'sessions')
  const files = (await readdir(root, { recursive: true })).filter(file => file.endsWith('.jsonl'))
  return new Map(await Promise.all(files.map(async file => {
    const rows = (await readFile(join(root, file), 'utf8')).trim().split('\n').map(line => JSON.parse(line) as Row)
    const prompts = rows.filter(row => row.type === 'user/message')
      .map(row => row.data?.content?.map(block => block.text).join(''))
    return [rows[0]?.id, prompts] as const
  })))
}

describe.skipIf(process.env.HB_CHECK_BUNDLE !== '1')('built Harness Bridge across MCP and DSH', () => {
  let base: string
  let root: string
  let state: string
  let home: string
  let owner: Awaited<ReturnType<typeof createDesktopFixture>> | undefined
  let ownerDb: JobStore | undefined
  const children: Cli[] = []

  beforeAll(async () => {
    for (const artifact of [CLI, ACP]) {
      await access(artifact).catch(() => { throw new Error(`HB_CHECK_BUNDLE=1 requires ${artifact}`) })
    }
  })
  beforeEach(async () => {
    base = await mkdtemp(join(await realpath(tmpdir()), 'hb-e2e-'))
    root = join(base, 'work')
    state = join(base, 'state')
    home = join(base, 'home')
    await Promise.all([root, state, home].map(dir => mkdir(dir)))
  })
  afterEach(async () => {
    try {
      const stopped = await Promise.allSettled(children.splice(0).map(cli => cli.close()))
      for (const result of stopped) if (result.status === 'rejected') throw result.reason
    } finally {
      try { await owner?.close() } finally {
        owner = undefined
        ownerDb?.close()
        ownerDb = undefined
        vi.unstubAllEnvs()
        if (base) await rm(base, { recursive: true, force: true, maxRetries: 3 })
      }
    }
  })

  async function connect(target: 'acp' | 'desktop') {
    const child = startCli(root, state, home, target)
    children.push(child)
    await child.connect()
    return child
  }

  it('returns queued receipts, runs independent ACP jobs in parallel, and resumes with the persisted IDs', async () => {
    const cli = await connect('acp')
    expect(await cli.ask('bridge_health')).toMatchObject({ target: 'acp', connected: false, openSessions: 0, simulation: true })
    const first = { requestId: 'first', text: '  第一条隔离模拟任务。\n' }
    const second = { requestId: 'second', text: '第二条隔离模拟任务。' }
    const [a, b, duplicate] = await Promise.all([
      submit(cli, first), submit(cli, second), cli.ask<Receipt>('bridge_submit', first),
    ])
    expect(a.id).not.toBe(b.id)
    expect(duplicate.id).toBe(a.id)

    const [doneA, doneB] = await Promise.all([complete(cli, a.id), complete(cli, b.id)])
    expect(doneA.sessionId).not.toBe(doneB.sessionId)
    const starts = await Promise.all([doneA, doneB].map(async ({ id }) => {
      const { events } = await cli.ask<Wait>('bridge_wait', { id, after: 0, timeoutMs: 0 })
      const start = events.find(event => event.type === 'status' && (event.data as { status?: string }).status === 'running')
      if (!start) throw new Error(`job ${id} did not enter running`)
      return start.at
    }))
    // Two submitted requests are not enough: both jobs entered running before either finished.
    expect(Math.max(...starts)).toBeLessThan(Math.min(doneA.updatedAt, doneB.updatedAt))
    expect(await cli.ask('bridge_health')).toMatchObject({ target: 'acp', connected: true, openSessions: 2 })
    await cli.denied('bridge_submit', { ...first, text: 'Same request, different input.' })
    await cli.close()

    const restarted = await connect('acp')
    expect(await restarted.ask('bridge_status', { id: a.id })).toMatchObject({ state: 'completed', sessionId: doneA.sessionId })
    expect(await restarted.ask('bridge_submit', first)).toMatchObject({ id: a.id, state: 'completed' })
    const continuation = { requestId: 'continue', sessionId: doneA.sessionId, text: '同一 ACP 会话继续。' }
    const continued = await complete(restarted, (await submit(restarted, continuation)).id)
    expect(continued.sessionId).toBe(doneA.sessionId)

    expect(await restarted.ask('bridge_route', { pick: 'ollama' })).toMatchObject({
      fixed: 'ollama', defaultPick: 'ollama', simulation: true,
    })
    const switched = { requestId: 'switch', text: '验证 Ollama 模拟线路。' }
    const changed = await complete(restarted, (await submit(restarted, switched)).id)
    expect(changed.result).toContain('Ollama')
    expect((await restarted.ask<Wait>('bridge_wait', { id: changed.id, after: 0, timeoutMs: 0 })).events).toContainEqual(expect.objectContaining({
      type: 'status.route', data: expect.objectContaining({ active: 'ollama', simulated: true }),
    }))
    await restarted.close()
    expect(await journalPrompts(state)).toEqual(new Map([
      [doneA.sessionId, [first.text, continuation.text]],
      [doneB.sessionId, [second.text]],
      [changed.sessionId, [switched.text]],
    ]))
    expect(await readdir(root)).toEqual([])
  }, 30_000)

  it('uses the owner-approved Desktop session and revokes access without falling back to ACP', async () => {
    // Unix peers must share an isolated HOME to find the same socket; Windows peers use a named pipe.
    if (process.platform !== 'win32') vi.stubEnv('HOME', home)
    const db = ownerDb = new JobStore(':memory:')
    const desktop = owner = await createDesktopFixture(async (host, studio) => {
      await host.plugin({
        inject: ['llm', 'agents', 'typert', 'typertGateway', 'connection', 'sessions'],
        apply(ctx) { installDesktop(ctx, studio, db) },
      })
    })
    const panel = async (action: PanelAction = { kind: 'read' }) =>
      parseView(await request(desktop.client, desktop.sessionId, action), desktop.sessionId)
    expect(await panel()).toMatchObject({ available: true, enabled: false })
    const prefix = `qa-${crypto.randomUUID().slice(0, 8)}`
    const { alias } = await panel({ kind: 'enable', alias: prefix })
    expect(alias).toMatch(new RegExp(`^${prefix}-[0-9a-f]{24}$`))

    const cli = await connect('desktop')
    expect(await cli.ask('bridge_connection')).toMatchObject({ target: 'desktop', paired: false })
    const pair = async (allowSend: boolean) => {
      const challenge = await cli.ask<Connection>('bridge_pair', { alias })
      expect(challenge).toMatchObject({ alias, target: 'desktop', pending: true, paired: false, allowSend: false })
      expect(challenge.code).toMatch(/^\d{6}$/)
      const pending = await vi.waitFor(async () => {
        const { pending } = await panel()
        expect(pending?.code).toBe(challenge.code)
        return pending!
      }, { timeout: 3_000 })
      await cli.denied('bridge_submit', { requestId: 'pending-denied', text: 'Await explicit owner approval.' })
      await panel({ kind: 'pair', id: pending.id, accept: true, allowSend })
      await expect.poll(() => cli.ask('bridge_connection'), { timeout: 4_000 }).toMatchObject({
        target: 'desktop', alias, paired: true, pending: false, allowSend,
      })
    }

    await pair(false)
    expect(await cli.ask('bridge_health')).toMatchObject({ target: 'desktop', ready: true, simulation: true, write: false })
    expect(await cli.ask('bridge_route')).toMatchObject({ simulation: true })
    await cli.denied('bridge_submit', { requestId: 'readonly-denied', text: 'Read-only is not send permission.' })
    await cli.denied('bridge_route', { pick: 'ollama' })
    expect(await panel({ kind: 'disconnect' })).toMatchObject({ connected: false, allowSend: false })
    await cli.denied('bridge_route')
    await expect.poll(() => cli.ask('bridge_connection'), { timeout: 4_000 }).toMatchObject({
      target: 'desktop', paired: false, allowSend: false,
    })

    await pair(true)
    await cli.denied('bridge_route', { sessionId: 'another-session', pick:'ollama' })
    await cli.denied('bridge_submit', { requestId: 'other-session', sessionId: 'unowned', text: 'Cannot select a second session.' })
    expect(await cli.ask('bridge_route', { pick: 'ollama' })).toMatchObject({ fixed: 'ollama', simulation: true })
    const input = { requestId: 'desktop-send', text: '只对已授权的本地模拟会话发送。' }
    const sent = await submit(cli, input)
    expect(await complete(cli, sent.id)).toMatchObject({ sessionId: desktop.sessionId, result: expect.stringContaining('Ollama') })
    expect(await cli.ask('bridge_submit', input)).toMatchObject({ id: sent.id, state: 'completed' })
    expect((await panel()).jobs).toEqual([expect.objectContaining({ id: sent.id, state: 'completed' })])

    expect(await panel({ kind: 'disable' })).toMatchObject({ enabled: false, connected: false, allowSend: false })
    // Send first, before a connection query could clear the CLI's stale peer.
    await cli.denied('bridge_submit', { requestId: 'revoked-denied', text: 'Must not reach Desktop or ACP.' })
    await cli.denied('bridge_status', { id: sent.id })
    expect(await cli.ask('bridge_connection')).toMatchObject({ target: 'desktop', paired: false, allowSend: false })
    expect(desktop.studio.get(desktop.sessionId).view().log.map(attempt => attempt.route)).toEqual(['ollama'])
    await cli.close()
    expect(await readdir(state)).not.toContain('acp')
    expect(await readdir(root)).toEqual([])
  }, 30_000)

  it('targets the right session through MCP, without tying up the control channel or changing the global selection', async () => {
    const cli=await connect('acp')
    const opened=await Promise.all(['alice','bob'].map(async name=>
      complete(cli,(await submit(cli,{requestId:name,text:'隔离会话 '+name})).id)))
    const [a,b]=opened
    await cli.denied('bridge_route',{sessionId:'unknown-session',pick:'ollama'})
    expect(await cli.ask('bridge_route',{sessionId:a.sessionId,pick:'ollama'})).toMatchObject({fixed:'ollama'})
    expect(await cli.ask('bridge_route',{sessionId:b.sessionId,pick:'go'})).toMatchObject({fixed:'go'})
    const requests = await Promise.all(opened.map((s,i)=>submit(cli,{requestId:'next-'+i,sessionId:s.sessionId,text:'分会话接续'})))
    const ends=await Promise.all(requests.map(j=>cli.ask<Wait>('bridge_wait',{id:j.id,until:'terminal',timeoutMs:5000})))
    for(const [i,{job}] of ends.entries()){
      expect(job.state).toBe('completed')
      expect(job.sessionId).toBe(opened[i].sessionId)
      expect(job.result).toContain(i===0?'Ollama':'OpenCode Go')
    }
    expect(await cli.ask('bridge_route')).toMatchObject({defaultPick:'auto'})
  },30_000)
})
