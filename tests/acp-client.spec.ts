import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, describe, expect, it } from 'vitest'
import {
  AcpClient,
  AcpClientError,
  AcpConnectionError,
  AcpRequestError,
  AcpTimeoutError,
} from '../src/acp-client.ts'
import { BASE_ENV, PEER, disposeAll, startPeer, tempDir } from './fixtures/acp-peer.harness.ts'

const WORKSPACE = tempDir()
const SECRET_ENV = 'ACP_CLIENT_TEST_PARENT_SECRET'
// libuv copies these from the parent on Windows when the given env lacks them.
const LIBUV_WINDOWS_VARS = new Set([
  'HOMEDRIVE', 'HOMEPATH', 'LOGONSERVER', 'PATH', 'SYSTEMDRIVE', 'SYSTEMROOT', 'TEMP',
  'USERDOMAIN', 'USERNAME', 'USERPROFILE', 'WINDIR',
])

afterEach(disposeAll)
afterAll(() => {
  delete process.env[SECRET_ENV]
})

describe('AcpClient options', () => {
  it('rejects commands that are not absolute paths and malformed env', () => {
    const base = { command: process.execPath, args: [PEER], cwd: tmpdir(), env: { ...BASE_ENV } }
    expect(() => new AcpClient({ ...base, command: 'node' })).toThrow(TypeError)
    expect(() => new AcpClient({ ...base, cwd: 'relative/dir' })).toThrow(TypeError)
    expect(() => new AcpClient({ ...base, env: { A: 1 as unknown as string } })).toThrow(TypeError)
    expect(() => new AcpClient({ ...base, args: [7 as unknown as string] })).toThrow(TypeError)
    expect(() => new AcpClient({ ...base, timeoutMs: 0 })).toThrow(TypeError)
  })

  it('requires connect() before session operations', async () => {
    const { client } = startPeer()
    await expect(client.open(WORKSPACE)).rejects.toBeInstanceOf(AcpClientError)
    await expect(client.prompt('nope', 'hi')).rejects.toBeInstanceOf(AcpClientError)
  })
})

describe('AcpClient handshake and prompt', () => {
  it('negotiates ACP v1 advertising no fs or terminal capability', async () => {
    const { client } = startPeer()
    await client.connect()
    await client.connect() // idempotent
    expect(client.sessionCapabilities).toEqual({ list: true, resume: true, close: true })
    const id = await client.open(WORKSPACE)
    const { text } = await client.prompt(id, 'init')
    const init = JSON.parse(text) as Record<string, unknown>
    expect(init['protocolVersion']).toBe(1)
    expect(init['clientCapabilities']).toEqual({ fs: { readTextFile: false, writeTextFile: false }, terminal: false })
  })

  it('returns only agent message text and streams sanitized updates in order', async () => {
    const { client, updates } = startPeer()
    await client.connect()
    const id = await client.open(WORKSPACE)
    const result = await client.prompt(id, 'hello')
    expect(result).toEqual({ stopReason: 'end_turn', text: 'echo: hello' })
    const kinds = updates.filter((entry) => entry.sessionId === id).map((entry) => entry.update['sessionUpdate'])
    expect(kinds).toEqual(['tool_call', 'tool_call_update', 'agent_message_chunk', 'agent_message_chunk', 'usage_update'])
    const wire = JSON.stringify(updates)
    expect(wire).not.toMatch(/SECRET|agent_thought_chunk/)
    expect(wire).toContain('file body')
  })

  it('separates distinct committed messages and passes stop reasons through', async () => {
    const { client } = startPeer()
    await client.connect()
    const id = await client.open(WORKSPACE)
    expect(await client.prompt(id, 'multi')).toEqual({ stopReason: 'end_turn', text: 'first\n\nsecond' })
    expect(await client.prompt(id, 'refusal')).toEqual({ stopReason: 'refusal', text: '' })
  })

  it('surfaces agent errors without breaking the session', async () => {
    const { client } = startPeer()
    await client.connect()
    const id = await client.open(WORKSPACE)
    const failure = await client.prompt(id, 'error').catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(AcpRequestError)
    expect((failure as AcpRequestError).code).toBe(-32603)
    expect((await client.prompt(id, 'again')).text).toBe('echo: again')
  })

  it('survives non-JSON noise, split multibyte characters and large messages', async () => {
    const { client } = startPeer()
    await client.connect()
    const id = await client.open(WORKSPACE)
    expect((await client.prompt(id, 'garbage')).text).toBe('still fine')
    expect((await client.prompt(id, 'unicode')).text).toBe('你好，世界🌏')
    expect((await client.prompt(id, 'big')).text).toHaveLength(1_000_000)
  })

  it('rejects a second prompt on the same session but runs sessions concurrently', async () => {
    const { client, updates } = startPeer()
    await client.connect()
    const [a, b] = await Promise.all([client.open(WORKSPACE), client.open(WORKSPACE)])
    const first = client.prompt(a, 'slow:6')
    await expect(client.prompt(a, 'slow:1')).rejects.toThrow(/already in flight/)
    const [ra, rb] = await Promise.all([first, client.prompt(b, 'slow:6')])
    const expected = (id: string): string => Array.from({ length: 6 }, (_, i) => `${id.slice(0, 4)}-${i};`).join('')
    expect(ra).toEqual({ stopReason: 'end_turn', text: expected(a) })
    expect(rb).toEqual({ stopReason: 'end_turn', text: expected(b) })
    const streamed = (id: string): string => updates
      .filter((entry) => entry.sessionId === id)
      .map((entry) => (entry.update['content'] as { text: string }).text)
      .join('')
    expect(streamed(a)).toBe(expected(a))
    expect(streamed(b)).toBe(expected(b))
  })
})

describe('AcpClient safety', () => {
  it('passes only the given env to the agent, never the parent environment', async () => {
    process.env[SECRET_ENV] = 'must-not-leak'
    const { client } = startPeer([], { env: { ...BASE_ENV, ACP_EXPLICIT: '1' } })
    await client.connect()
    const id = await client.open(WORKSPACE)
    const keys = JSON.parse((await client.prompt(id, 'env')).text) as string[]
    expect(keys).toContain('ACP_EXPLICIT')
    expect(keys).not.toContain(SECRET_ENV)
    const allowed = new Set(['ACP_EXPLICIT', ...Object.keys(BASE_ENV)].map((key) => key.toUpperCase()))
    for (const key of keys) {
      const upper = key.toUpperCase()
      expect(allowed.has(upper) || (process.platform === 'win32' && LIBUV_WINDOWS_VARS.has(upper))).toBe(true)
    }
  })

  it('never allows a permission request: picks reject, else cancelled', async () => {
    const { client } = startPeer()
    await client.connect()
    const id = await client.open(WORKSPACE)
    expect((await client.prompt(id, 'permission')).text)
      .toBe('permission={"outcome":"selected","optionId":"reject-once"}')
    expect((await client.prompt(id, 'permission:allow-only')).text).toBe('permission={"outcome":"cancelled"}')
  })

  it('refuses file, terminal, elicitation and unknown client methods', async () => {
    const { client } = startPeer()
    await client.connect()
    const id = await client.open(WORKSPACE)
    expect((await client.prompt(id, 'client-methods')).text).toBe(
      'fs/read_text_file=-32601,fs/write_text_file=-32601,terminal/create=-32601,elicitation/create=-32601,x/custom=-32601',
    )
  })

  it('validates workspace paths before sending', async () => {
    const { client } = startPeer()
    await client.connect()
    await expect(client.open('relative')).rejects.toBeInstanceOf(TypeError)
    await expect(client.resume('id', 'relative')).rejects.toBeInstanceOf(TypeError)
  })
})

describe('AcpClient handshake failures', () => {
  it('times out a silent initialize and stops the process', async () => {
    const { client, exits } = startPeer(['--init-delay', '5000'], { timeoutMs: 200 })
    await expect(client.connect()).rejects.toBeInstanceOf(AcpTimeoutError)
    await expect(client.connect()).rejects.toThrow(/create a new AcpClient/)
    expect(exits).toEqual([])
  })

  it('refuses an agent that negotiates another protocol version', async () => {
    const { client } = startPeer(['--protocol', '2'])
    await expect(client.connect()).rejects.toThrow(/unsupported ACP protocol version 2/)
  })

  it('reports an agent that exits during initialize without calling onExit', async () => {
    const { client, exits } = startPeer(['--exit-on-init'])
    await expect(client.connect()).rejects.toBeInstanceOf(AcpConnectionError)
    expect(exits).toEqual([])
  })

  it('reports a missing executable', async () => {
    const { client } = startPeer([], { command: join(tmpdir(), 'definitely-missing-acp-agent.exe') })
    await expect(client.connect()).rejects.toBeInstanceOf(AcpConnectionError)
  })
})

describe('AcpClient onChild', () => {
  it('adds an ipc channel and hands over the child only when onChild is given', async () => {
    const seen: unknown[] = []
    const withHook = startPeer([], {
      onChild: (child) => {
        seen.push(child.connected)
      },
    })
    await withHook.client.connect()
    expect(seen).toEqual([true])
    const a = await withHook.client.open(WORKSPACE)
    expect((await withHook.client.prompt(a, 'ipc')).text).toBe('ipc=true')

    const plain = startPeer()
    await plain.client.connect()
    const b = await plain.client.open(WORKSPACE)
    expect((await plain.client.prompt(b, 'ipc')).text).toBe('ipc=false')
  })

  it('fails connect when the hook throws', async () => {
    const { client } = startPeer([], {
      onChild: () => {
        throw new Error('hook failed')
      },
    })
    await expect(client.connect()).rejects.toThrow(/hook failed/)
  })
})
