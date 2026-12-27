import { fileURLToPath } from 'node:url'
import { Client, type CallToolRequest, type CallToolResult, type VersionNegotiationMode } from '@modelcontextprotocol/client'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'
import { afterEach, describe, expect, it } from 'vitest'

type Args = CallToolRequest['params']['arguments']
const fixture = fileURLToPath(new URL('./fixtures/mcp-server.ts', import.meta.url))

const sessions: Array<{ client: Client; wireErrors: Error[] }> = []

async function start(mode: VersionNegotiationMode = 'legacy') {
  const transport = new StdioClientTransport({ command: process.execPath, args: [fixture], stderr: 'pipe' })
  const client = new Client({ name: 'bridge-test-client', version: '1.0.0' }, { versionNegotiation: { mode } })
  const wireErrors: Error[] = []
  client.onerror = error => wireErrors.push(error)
  sessions.push({ client, wireErrors })

  let stderr = ''
  const waiting = Promise.withResolvers<void>()
  transport.stderr?.on('data', (chunk: Buffer) => {
    stderr += chunk.toString('utf8')
    if (stderr.includes('fixture:waiting\n')) waiting.resolve()
  })
  // Starting the fixture (TypeScript, the SDK and src/mcp.ts) takes seconds on a busy machine.
  await client.connect(transport, { timeout: 15_000 })

  return {
    client,
    call: (name: string, args?: Args) => client.callTool(
      args === undefined ? { name } : { name, arguments: args },
      { timeout: 5_000 },
    ),
    stderr: () => stderr,
    waiting: waiting.promise,
  }
}

function resultText(result: CallToolResult): string {
  expect(result.content).toHaveLength(1)
  const block = result.content[0]
  if (block.type !== 'text') throw new Error(`Unexpected block type: ${block.type}`)
  return block.text
}

function value(result: CallToolResult): unknown {
  expect(result.isError).not.toBe(true)
  return JSON.parse(resultText(result))
}

afterEach(async () => {
  for (const { client, wireErrors } of sessions.splice(0)) {
    await client.close()
    expect(wireErrors).toEqual([])
  }
})

describe('local MCP over stdio', () => {
  it('lists exactly the 11 strict tools and dispatches each public command', async () => {
    const { client, call } = await start()
    const cases = [
      ['bridge_status', { id: 'task:1' }, 'status'],
      ['bridge_list', { limit: 100 }, 'list'],
      ['bridge_events', { id: 'task:1', after: 0, limit: 2 }, 'events'],
      ['bridge_wait', { id: 'task:1', after: 3, timeoutMs: 15_000 }, 'wait'],
      ['bridge_cancel', { id: 'task:1' }, 'cancel'],
      ['bridge_route', { pick: 'ollama' }, 'route'],
      ['bridge_pair', { alias: 'local-1' }, 'pair'],
      ['bridge_connection', {}, 'connection'],
    ] as const
    const { tools } = await client.listTools()
    expect(tools.map(tool => tool.name).sort()).toEqual([
      ...cases.map(([name]) => name), 'bridge_submit', 'bridge_disconnect', 'bridge_health',
    ].sort())
    for (const tool of tools) {
      expect(tool.description).toMatch(/\p{Script=Han}/u)
      expect(tool.inputSchema).toMatchObject({ type: 'object', additionalProperties: false })
    }
    expect(tools.find(tool => tool.name === 'bridge_submit')?.inputSchema.required).toEqual(['requestId', 'text'])

    const taskText = ` ${'你'.repeat(31_998)}\n`
    const id = 'r'.repeat(100)
    expect(value(await call('bridge_submit', { requestId: id, sessionId: 'session.7', text: taskText }))).toEqual({
      command: { kind: 'submit', requestId: id, sessionId: 'session.7' },
      textLength: 32_000,
      preservedWhitespace: true,
    })
    for (const [name, args, kind] of cases) {
      expect(value(await call(name, args))).toEqual({ command: { kind, ...args } })
    }
    expect(value(await call('bridge_route'))).toEqual({ command: { kind: 'route' } })
    expect(value(await call('bridge_disconnect'))).toBeNull()
    expect(value(await call('bridge_health'))).toEqual({
      command: { kind: 'health' },
      calls: ['submit', ...cases.map(([, , kind]) => kind), 'route', 'disconnect', 'health'],
    })
  })

  it('rejects unauthorized fields and invalid arguments before they reach Handle', async () => {
    const { call } = await start()
    const submit = { requestId: 'fixture-1', text: '任务' }
    const forbidden = ['command', 'cwd', 'env', 'profile', 'url', 'account', 'payment', 'kind', 'fake-private-key']
    const invalid: [string, Args][] = [
      ...forbidden.map((field): [string, Args] => ['bridge_submit', { ...submit, [field]: 'private-fixture-value' }]),
      ['bridge_submit', { ...submit, requestId: 'r'.repeat(101) }],
      ['bridge_submit', { ...submit, sessionId: '../other' }],
      ['bridge_submit', { ...submit, text: '\n  ' }],
      ['bridge_submit', { ...submit, text: '' }],
      ['bridge_submit', { ...submit, text: 'a'.repeat(32_001) }],
      ['bridge_submit', { ...submit, text: 'a\0b' }],
      ['bridge_submit', { requestId: 'fixture-1' }],
      ['bridge_status', { id: 'task\n' }],
      ['bridge_list', { limit: 101 }],
      ['bridge_list', { limit: 0 }],
      ['bridge_list', { limit: '2' }],
      ['bridge_events', { id: 'task', after: -1 }],
      ['bridge_events', { id: 'task', limit: 1.5 }],
      ['bridge_wait', { id: 'task', timeoutMs: 600_001 }],
      ['bridge_wait', { id: 'task', timeoutMs: -1 }],
      ['bridge_wait', { id: 'task', timeoutMs: 1.5 }],
      ['bridge_route', { pick: 'official' }],
      ['bridge_route', { pick: 'BAD ROUTE' }],
      ['bridge_pair', { alias: 'Local-1' }],
      ['bridge_pair', { alias: 'local_url' }],
      ['bridge_health', { account: 'private-fixture-value' }],
    ]
    for (const [name, args] of invalid) {
      const result = await call(name, args)
      expect(result.isError, name).toBe(true)
      expect(resultText(result)).not.toMatch(/private-fixture-value|fake-private-key/)
    }
    await expect(call('bridge_exec', {})).rejects.toMatchObject({ code: -32602 })
    expect(value(await call('bridge_health'))).toEqual({ command: { kind: 'health' }, calls: ['health'] })
  })

  it('marks handler errors without disclosing the thrown exception', async () => {
    const { call, stderr } = await start()
    const response = await call('bridge_submit', { requestId: 'fixture-handler-error', text: 'fake-prompt' })
    expect(response.isError).toBe(true)
    const body = resultText(response)
    expect(JSON.parse(body)).toMatchObject({ error: { code: 'bridge_command_failed' } })
    expect(body).not.toMatch(/fake-key|fake-prompt/)
    expect(stderr()).toBe('')
    expect(value(await call('bridge_health'))).toMatchObject({ calls: ['submit', 'health'] })
  })

  it('answers status and cancel while a wait is in flight', async () => {
    const { call, waiting } = await start()
    const id = 'blocking-task'
    const pending = call('bridge_wait', { id })
    void pending.catch(() => {})
    await waiting
    expect(value(await call('bridge_status', { id }))).toMatchObject({ waiting: true })
    expect(value(await call('bridge_cancel', { id }))).toEqual({ command: { kind: 'cancel', id } })
    expect(value(await pending)).toEqual({ command: { kind: 'wait', id, until: 'terminal' }, outcome: 'cancelled' })
  })

  it('runs async cleanup once on stdin EOF, including with a request in flight', async () => {
    const { client, call, waiting, stderr } = await start()
    const pending = call('bridge_wait', { id: 'blocking-task' })
    const closed = expect(pending).rejects.toThrow(/connection closed/i)
    await waiting
    await client.close()
    await closed
    expect(stderr()).toBe('fixture:waiting\nfixture:closed\nfixture:returned\n')
  })

  it('negotiates the SDK 2.2 modern stdio revision as well', async () => {
    const { client, call } = await start({ pin: '2026-07-28' })
    expect((await client.listTools()).tools).toHaveLength(11)
    expect(value(await call('bridge_health'))).toEqual({ command: { kind: 'health' }, calls: ['health'] })
  })
})
