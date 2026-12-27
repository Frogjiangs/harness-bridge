// R6 / A03: optional device key on the local link (local-link.ts). Throwaway pipe names only;
// no DSH profile, credential, network or persistence.
import { createCipheriv, createHash, createPublicKey, diffieHellman, generateKeyPairSync, hkdfSync, randomBytes } from 'node:crypto'
import { createConnection, type Socket } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import {
  connectLocal, listenLocal, LocalLinkError, resolveLocalLinkPath,
  type ConnectLocalOptions, type ListenLocalOptions, type LocalLinkEndReason,
} from '../../../src/local-link.ts'

const cleanups: Array<() => unknown> = []
afterEach(async () => { while (cleanups.length > 0) await cleanups.pop()?.() })

const name = () => `hb-dk-${process.pid}-${randomBytes(6).toString('hex')}`
const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))

async function listen(deviceKey?: Uint8Array) {
  const pairs: string[] = []
  const gone: Array<[string, LocalLinkEndReason]> = []
  const alias = name()
  const listener = await listenLocal({
    name: alias, deviceKey,
    onPair: async peer => { pairs.push(peer.code); return true },
    handle: async (_peer, body) => ({ echo: body }),
    onDisconnect: (id, reason) => { gone.push([id, reason]) },
  })
  cleanups.push(() => listener.close())
  return { alias, listener, pairs, gone }
}

async function connect(alias: string, deviceKey?: Uint8Array) {
  const codes: string[] = []
  const conn = await connectLocal({ name: alias, deviceKey, onCode: code => codes.push(code), timeoutMs: 4000 })
  cleanups.push(() => conn.close())
  return { conn, codes }
}

async function refused(promise: Promise<unknown>): Promise<LocalLinkError> {
  const err = await promise.then(() => { throw Error('expected a refusal') }, (e: unknown) => e)
  expect(err).toBeInstanceOf(LocalLinkError)
  return err as LocalLinkError
}

describe('device key on the local link', () => {
  it('pairs when both sides hold the same key; onPair still decides and both see one code', async () => {
    const key = randomBytes(32)
    const h = await listen(key)
    const { conn, codes } = await connect(h.alias, Buffer.from(key))
    expect(h.pairs).toEqual(codes)
    expect(codes[0]).toMatch(/^\d{6}$/)
    expect(await conn.request('x')).toEqual({ echo: 'x' })
  })

  it.each([
    ['the listener holds a key and the client none', true, false],
    ['the client holds a key and the listener none', false, true],
    ['the two keys differ', true, true],
  ])('refuses before onPair when %s', async (_label, listenerKey, clientKey) => {
    const h = await listen(listenerKey ? randomBytes(32) : undefined)
    const err = await refused(connect(h.alias, clientKey ? randomBytes(32) : undefined))
    expect(err.code).toBe('E_LINK_PROTOCOL')
    expect(err.reason).toBe('device-key')
    await sleep(50)
    expect(h.pairs).toEqual([]) // the owner is never asked
    expect(h.gone).toEqual([]) // nothing was announced, so nothing is reported gone
  })

  it('keeps serving the right device after a mismatched attempt', async () => {
    const key = randomBytes(32)
    const h = await listen(key)
    await refused(connect(h.alias, randomBytes(32)))
    const { conn } = await connect(h.alias, key)
    expect(await conn.request(1)).toEqual({ echo: 1 })
    expect(h.pairs).toHaveLength(1)
  })

  it('copies the key: changing the caller buffer later changes nothing', async () => {
    const key = randomBytes(32)
    const original = Buffer.from(key)
    const h = await listen(key)
    key.fill(7)
    const { conn } = await connect(h.alias, original)
    expect(await conn.request('ok')).toEqual({ echo: 'ok' })
  })

  it('rejects malformed keys on both sides as E_LINK_OPTIONS', async () => {
    for (const bad of [randomBytes(31), randomBytes(33), Buffer.alloc(32), 'x'.repeat(32), [1, 2, 3]]) {
      const listenOptions = { name: name(), onPair: async () => true, handle: async () => null, deviceKey: bad } as unknown as ListenLocalOptions
      await expect(listenLocal(listenOptions)).rejects.toMatchObject({ code: 'E_LINK_OPTIONS' })
      const connectOptions = { name: name(), onCode: () => undefined, deviceKey: bad } as unknown as ConnectLocalOptions
      await expect(connectLocal(connectOptions)).rejects.toMatchObject({ code: 'E_LINK_OPTIONS' })
    }
  })

  it('derives keys as documented: HKDF(shared ‖ deviceKey) in the separate +device domain', async () => {
    const key = randomBytes(32)
    const h = await listen(key)
    // Default-domain derivation (the plain protocol) must fail against a device listener ...
    expect(await handshakeByHand(h.alias, 'hb-local-link/1', undefined)).toEqual({ accepted: false, clearBye: 'handshake' })
    // ... the key under the default domain too, so the two domains never share keys ...
    expect(await handshakeByHand(h.alias, 'hb-local-link/1', key)).toEqual({ accepted: false, clearBye: 'handshake' })
    // ... and only the documented device derivation is accepted.
    expect(await handshakeByHand(h.alias, 'hb-local-link/1+device', key)).toEqual({ accepted: true })
    expect(h.pairs).toHaveLength(1)
  })

  it('reports a connection that drops without a goodbye as link-lost', async () => {
    const h = await listen()
    expect(await handshakeByHand(h.alias, 'hb-local-link/1', undefined)).toEqual({ accepted: true })
    while (cleanups.length > 1) await cleanups.pop()?.() // destroy the raw socket, keep the listener
    for (const end = Date.now() + 3000; h.gone.length === 0 && Date.now() < end;) await sleep(5)
    expect(h.gone.map(([, reason]) => reason)).toEqual(['link-lost'])
  })
})

/** Independent client: commit, hello, reveal, then E{ready} sealed with the chosen derivation. */
async function handshakeByHand(alias: string, domain: string, deviceKey: Buffer | undefined) {
  const socket: Socket = await new Promise((resolve, reject) => {
    const s = createConnection({ path: resolveLocalLinkPath(alias) })
    s.once('connect', () => resolve(s))
    s.once('error', reject)
  })
  cleanups.push(() => socket.destroy())
  socket.on('error', () => undefined)
  let buffer = Buffer.alloc(0)
  let closed = false
  socket.on('data', chunk => { buffer = Buffer.concat([buffer, chunk]) })
  socket.on('close', () => { closed = true })
  const frame = async (): Promise<Buffer | undefined> => {
    for (const until = Date.now() + 3000; Date.now() < until;) {
      if (buffer.length >= 4 && buffer.length >= 4 + buffer.readUInt32BE(0)) {
        const length = buffer.readUInt32BE(0)
        const payload = buffer.subarray(4, 4 + length)
        buffer = buffer.subarray(4 + length)
        return payload
      }
      if (closed) return undefined
      await sleep(5)
    }
    throw Error('no frame in time')
  }
  const send = (payload: Buffer) => {
    const head = Buffer.alloc(4)
    head.writeUInt32BE(payload.length, 0)
    socket.write(Buffer.concat([head, payload]))
  }
  const opening = JSON.parse(String(await frame())) as { c: string }
  const commit = Buffer.from(opening.c, 'base64url')
  const { privateKey, publicKey } = generateKeyPairSync('x25519')
  const pubText = String(publicKey.export({ format: 'jwk' }).x)
  const nonce = randomBytes(32)
  send(Buffer.from(JSON.stringify({ t: 'hello', v: 1, pub: pubText, n: nonce.toString('base64url') })))
  const reveal = JSON.parse(String(await frame())) as { pub: string; n: string }
  const shared = diffieHellman({ privateKey, publicKey: createPublicKey({ key: { kty: 'OKP', crv: 'X25519', x: reveal.pub }, format: 'jwk' }) })
  const transcript = createHash('sha256').update(`${domain}|transcript|${alias}|`).update(commit)
    .update(Buffer.from(pubText, 'base64url')).update(nonce)
    .update(Buffer.from(reveal.pub, 'base64url')).update(Buffer.from(reveal.n, 'base64url')).digest()
  const ikm = deviceKey === undefined ? shared : Buffer.concat([shared, deviceKey])
  const keys = Buffer.from(hkdfSync('sha256', ikm, transcript, `${domain}|keys`, 64))
  const cipher = createCipheriv('aes-256-gcm', keys.subarray(0, 32), Buffer.alloc(12), { authTagLength: 16 })
  send(Buffer.concat([cipher.update(Buffer.from(JSON.stringify({ t: 'ready' }))), cipher.final(), cipher.getAuthTag()]))
  const answer = await frame()
  if (answer === undefined) throw Error('closed without a word')
  try {
    const clear = JSON.parse(String(answer)) as { t?: string; reason?: string }
    if (clear.t === 'bye') return { accepted: false, clearBye: clear.reason }
  } catch {
    // sealed: the listener accepted our E{ready} and answered under the session keys
  }
  return { accepted: true }
}
