// R6 / H01: an unauthenticated local process can hold every pre-pairing slot of a listener.
// Real named pipes (throwaway names); no DSH profile, model call or network.
// Expected to FAIL until the listener stops letting idle, unauthenticated sockets lock out
// the legitimate client (desired behaviour is asserted; the failure message carries the actual one).
import { randomBytes } from 'node:crypto'
import { createConnection, type Socket } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import { connectLocal, listenLocal, resolveLocalLinkPath, type LocalLinkError } from '../../../../src/local-link.ts'

const cleanups: Array<() => unknown> = []
afterEach(async () => { while (cleanups.length > 0) await cleanups.pop()?.() })
const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))
const linkName = () => `hb-h01-flood-${process.pid}-${randomBytes(4).toString('hex')}`

/** A "remembered" listener: device key, auto-accept (as remembered-host's onPair does). */
async function rememberedListener(name: string, key: Buffer, limits?: { handshakeTimeoutMs?: number }) {
  const server = await listenLocal({ name, deviceKey: key, onPair: async () => true, handle: async () => 'pong' }, limits)
  cleanups.push(() => server.close())
  return server
}

/** One idle socket: connects, reads the listener's commit frame, then says nothing. */
function idleSocket(name: string): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = createConnection(resolveLocalLinkPath(name))
    socket.on('error', () => undefined)
    socket.once('data', () => resolve(socket)) // the listener wrote its commit: a pending slot is ours
    socket.once('close', () => reject(Error('dropped before commit')))
  })
}

async function legitimateTry(name: string, key: Buffer): Promise<{ ok: true } | { ok: false; code: string; reason?: string }> {
  try {
    const conn = await connectLocal({ name, deviceKey: key, onCode: () => undefined, timeoutMs: 3000 })
    const reply = await conn.request({ kind: 'health' }, 2000)
    conn.close()
    return reply === 'pong' ? { ok: true } : { ok: false, code: 'BAD_REPLY' }
  } catch (e) {
    const err = e as LocalLinkError
    return { ok: false, code: err.code, reason: err.reason }
  }
}

describe('H01-1 pre-pairing slots can be held by any local process', () => {
  it('four idle sockets (default limits) lock the remembered client out', async () => {
    const name = linkName()
    const key = randomBytes(32)
    await rememberedListener(name, key)
    // Control: the client gets in when nobody squats.
    expect(await legitimateTry(name, key)).toEqual({ ok: true })

    const idle: Socket[] = []
    for (let i = 0; i < 4; i++) idle.push(await idleSocket(name))
    cleanups.push(() => idle.forEach(s => s.destroy()))

    const result = await legitimateTry(name, key)
    // Desired: an idle, unauthenticated socket never denies the device that holds the key.
    expect(result, `legitimate client while 4 idle sockets wait: ${JSON.stringify(result)}`).toEqual({ ok: true })
  })

  it('an attacker that reconnects on every drop keeps the client out across a 10 s drop cycle', { timeout: 20_000 }, async () => {
    const name = linkName()
    const key = randomBytes(32)
    // Production limits: idle sockets are dropped after 10 s and simply come back.
    await rememberedListener(name, key)
    let stop = false
    const live = new Set<Socket>()
    const hold = (): void => {
      if (stop) return
      const socket = createConnection(resolveLocalLinkPath(name))
      live.add(socket)
      socket.on('error', () => undefined)
      socket.once('close', () => { live.delete(socket); setImmediate(hold) })
    }
    for (let i = 0; i < 6; i++) hold()
    cleanups.push(() => { stop = true; for (const s of live) s.destroy() })
    await sleep(100)

    const tries: Array<Awaited<ReturnType<typeof legitimateTry>>> = []
    for (const end = Date.now() + 12_000; Date.now() < end;) {
      tries.push(await legitimateTry(name, key))
      await sleep(200)
    }
    const ok = tries.filter(t => t.ok).length
    // Desired: idle unauthenticated sockets never cost the key holder a try (without them every try succeeds).
    expect(ok, `successes ${ok}/${tries.length}; failures: ${JSON.stringify([...new Set(tries.filter(t => !t.ok).map(t => JSON.stringify(t)))])}`).toBe(tries.length)
  })
})
