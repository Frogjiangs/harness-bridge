import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { AcpClientError, AcpConnectionError, AcpRequestError, AcpTimeoutError } from '../src/acp-client.ts'
import { disposeAll, isAlive, sleep, spawnedPids, startPeer, tempDir } from './fixtures/acp-peer.harness.ts'

const WORKSPACE = tempDir()

afterEach(disposeAll)

describe('AcpClient cancel', () => {
  it('cancels an in-flight prompt and keeps the session usable', async () => {
    const { client } = startPeer()
    await client.connect()
    const id = await client.open(WORKSPACE)
    const running = client.prompt(id, 'hang')
    await sleep(50)
    await client.cancel(id)
    expect(await running).toEqual({ stopReason: 'cancelled', text: 'working' })
    expect((await client.prompt(id, 'after')).text).toBe('echo: after')
  })

  it('refuses to infer cancellation from an error after the request', async () => {
    const { client } = startPeer()
    await client.connect()
    const id = await client.open(WORKSPACE)
    const running = client.prompt(id, 'cancel-error')
    await sleep(30)
    await client.cancel(id)
    expect((await running).stopReason).toBe('cancel_unconfirmed')
  })

  it('settles locally when the agent ignores cancel, within timeoutMs', async () => {
    const { client } = startPeer([], { timeoutMs: 300 })
    await client.connect()
    const id = await client.open(WORKSPACE)
    const running = client.prompt(id, 'hang-ignore-cancel')
    await sleep(30)
    const started = Date.now()
    await client.cancel(id)
    expect(Date.now() - started).toBeLessThan(2_000)
    expect(await running).toEqual({ stopReason: 'cancel_unconfirmed', text: '' })
  })

  it('is a no-op for unknown sessions and idle sessions', async () => {
    const { client } = startPeer()
    await client.connect()
    await client.cancel('unknown-session')
    const id = await client.open(WORKSPACE)
    await client.cancel(id)
    expect((await client.prompt(id, 'x')).text).toBe('echo: x')
  })
})

describe('AcpClient close', () => {
  it('is idempotent, shares concurrent calls and stops forwarding updates', async () => {
    const { client, updates } = startPeer()
    await client.connect()
    const id = await client.open(WORKSPACE)
    await client.prompt(id, 'one')
    const first = client.close(id)
    expect(client.close(id)).toBe(first)
    await first
    await client.close(id)
    await client.close('never-opened')
    await expect(client.prompt(id, 'two')).rejects.toBeInstanceOf(AcpClientError)
    const count = updates.length
    await sleep(30)
    expect(updates.length).toBe(count)
  })

  it('settles a running prompt as cancelled when its session closes', async () => {
    const { client } = startPeer()
    await client.connect()
    const id = await client.open(WORKSPACE)
    const running = client.prompt(id, 'hang')
    await sleep(30)
    await client.close(id)
    expect((await running).stopReason).toBe('cancelled')
  })

  it('times out a silent session/close once, then treats the session as closed', async () => {
    const { client } = startPeer(['--hang-close'], { timeoutMs: 200 })
    await client.connect()
    const id = await client.open(WORKSPACE)
    const running = client.prompt(id, 'hang-ignore-cancel')
    await expect(client.close(id)).rejects.toBeInstanceOf(AcpTimeoutError)
    expect(await running).toEqual({stopReason:'cancel_unconfirmed',text:''})
    await client.close(id)
  })

  it('closes locally when the agent has no session/close', async () => {
    const { client } = startPeer(['--no-close'])
    await client.connect()
    const id = await client.open(WORKSPACE)
    const running = client.prompt(id, 'hang')
    await sleep(30)
    await client.close(id)
    expect((await running).stopReason).toBe('cancelled')
  })
})

describe('AcpClient persistence: list and resume', () => {
  it('lists, resumes and prompts a session created by an earlier process', async () => {
    const store = join(tempDir(), 'sessions.json')
    const first = startPeer(['--store', store])
    await first.client.connect()
    const id = await first.client.open(WORKSPACE)
    await first.client.prompt(id, 'remember')
    await first.client.close(id)
    await first.client.dispose()

    const second = startPeer(['--store', store])
    await second.client.connect()
    expect(await second.client.list()).toEqual({ sessions: [{ sessionId: id, cwd: WORKSPACE }] })
    await second.client.resume(id, WORKSPACE)
    await second.client.resume(id, WORKSPACE) // already open here: no-op
    await expect(second.client.resume(id, tempDir())).rejects.toThrow(/already open/)
    expect((await second.client.prompt(id, 'back')).text).toBe('echo: back')
    expect(await second.client.list()).toEqual({ sessions: [] })
    await second.client.close(id)
    await second.client.resume(id, WORKSPACE) // resumable again after close
    expect((await second.client.prompt(id, 'again')).text).toBe('echo: again')
  })

  it('surfaces agent refusals to resume', async () => {
    const store = join(tempDir(), 'sessions.json')
    const first = startPeer(['--store', store])
    await first.client.connect()
    const id = await first.client.open(WORKSPACE)
    await first.client.dispose()
    const second = startPeer(['--store', store])
    await second.client.connect()
    await expect(second.client.resume('missing', WORKSPACE)).rejects.toBeInstanceOf(AcpRequestError)
    await expect(second.client.resume(id, tempDir())).rejects.toThrow(/cwd does not match/)
  })

  it('follows every session/list page', async () => {
    const store = join(tempDir(), 'sessions.json')
    const writer = startPeer(['--store', store])
    await writer.client.connect()
    const ids: string[] = []
    for (let i = 0; i < 5; i += 1) ids.push(await writer.client.open(WORKSPACE))
    await writer.client.dispose()
    const reader = startPeer(['--store', store, '--page-size', '2'])
    await reader.client.connect()
    const listed = await reader.client.list() as { sessions: Array<{ sessionId: string }> }
    expect(listed.sessions.map((entry) => entry.sessionId).sort()).toEqual([...ids].sort())
  })

  it('requires advertised capabilities', async () => {
    const { client } = startPeer(['--no-resume', '--no-list'])
    await client.connect()
    await expect(client.resume('x', WORKSPACE)).rejects.toThrow(/session\/resume/)
    await expect(client.list()).rejects.toThrow(/session\/list/)
  })

  it('closes a session that session/new created after the client stopped waiting', async () => {
    const store = join(tempDir(), 'sessions.json')
    const { client } = startPeer(['--store', store, '--new-delay', '400'], { timeoutMs: 150 })
    await client.connect()
    await expect(client.open(WORKSPACE)).rejects.toBeInstanceOf(AcpTimeoutError)
    // Active sessions are not listed; the late orphan was closed, so it is.
    // The late reply comes at 400 ms only on an idle machine: wait for it, up to a bound.
    const end = Date.now() + 10_000
    let listed = await client.list() as { sessions: unknown[] }
    while (listed.sessions.length === 0 && Date.now() < end) {
      await sleep(50)
      listed = await client.list() as { sessions: unknown[] }
    }
    expect(listed.sessions).toHaveLength(1)
  })
})

describe('AcpClient disconnect and dispose', () => {
  it('fails fast after an agent crash, fires onExit once and never respawns', async () => {
    const log = join(tempDir(), 'spawns.log')
    const { client, exits } = startPeer(['--spawn-log', log])
    await client.connect()
    const id = await client.open(WORKSPACE)
    const crashed = await client.prompt(id, 'crash').catch((error: unknown) => error)
    expect(crashed).toBeInstanceOf(AcpConnectionError)
    expect(String(crashed)).toMatch(/exited \(code 3\)/)
    await expect(client.open(WORKSPACE)).rejects.toBeInstanceOf(AcpConnectionError)
    await expect(client.connect()).rejects.toThrow(/create a new AcpClient/)
    await client.cancel(id)
    await client.close(id)
    await client.dispose()
    expect(exits).toHaveLength(1)
    expect(spawnedPids(log)).toHaveLength(1)
  })

  it('disposes idempotently, closes sessions and kills an agent that ignores EOF', async () => {
    const log = join(tempDir(), 'spawns.log')
    const { client, exits } = startPeer(['--linger', '--spawn-log', log], { timeoutMs: 300 })
    await client.connect()
    const id = await client.open(WORKSPACE)
    const running = client.prompt(id, 'hang')
    await sleep(30)
    const disposal = client.dispose()
    expect(client.dispose()).toBe(disposal)
    await disposal
    expect((await running).stopReason).toBe('cancelled')
    const [pid] = spawnedPids(log)
    expect(pid).toBeDefined()
    expect(isAlive(pid ?? 0)).toBe(false)
    expect(exits).toEqual([])
    await expect(client.open(WORKSPACE)).rejects.toThrow(/disposed/)
    await expect(client.connect()).rejects.toThrow(/disposed/)
    await client.cancel(id)
    await client.close(id)
  })

  it('aborts a pending connect on dispose', async () => {
    const { client } = startPeer(['--init-delay', '5000'])
    const connecting = client.connect()
    await sleep(100)
    await client.dispose()
    await expect(connecting).rejects.toBeInstanceOf(AcpConnectionError)
  })

  it('disposes a never-connected client', async () => {
    const { client } = startPeer()
    await client.dispose()
    await expect(client.connect()).rejects.toThrow(/disposed/)
  })
})
