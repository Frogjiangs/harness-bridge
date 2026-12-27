// R6 / N01: regression and compatibility tests for the four local-link / desktop host fixes:
// 1. Busy pairing prompt (no phantom code, squatter cannot be approved by T3's code).
// 2. 2 s hello deadline, busy rejection when all pending slots already sent hello, eviction bye.
// 3. Disconnected client releases only its own waits without affecting other peers or the job.
// 4. Disable/unload reports host-closed while panel disconnect still reports revoked.
// 5. 0.2.15 wire client compatibility (plain + remembered device key) against the new listener.
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
  randomUUID,
} from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { createConnection, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { parseView, request, type BridgeView, type PanelAction } from '../../../src/client/remote.ts'
import { DesktopClient } from '../../../src/desktop-client.ts'
import { createDesktopHost, installDesktop, type DesktopPort } from '../../../src/desktop.ts'
import { createDesktopHealth, NEXT } from '../../../src/health-report.ts'
import { challenge, verifyIdentity } from '../../../src/identity.ts'
import {
  connectLocal,
  listenLocal,
  resolveLocalLinkPath,
  type LocalLinkError,
} from '../../../src/local-link.ts'
import { devicePipe, enrollDevice, loadDevice } from '../../../src/remembered-device.ts'
import { JobStore } from '../../../src/store.ts'
import { createDesktopFixture, type DesktopFixture } from '../../desktop-fixture.ts'

type ClientState = {
  paired: boolean
  pending: boolean
  code?: string
  error?: string
  message?: string
  ended?: { reason: string; at: number }
}

const cleanups: Array<() => unknown> = []
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.()
})

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))
async function until(check: () => boolean | Promise<boolean>, ms = 5000) {
  for (const end = Date.now() + ms; !(await check());) {
    if (Date.now() > end) throw Error('condition not met in time')
    await sleep(10)
  }
}

const linkName = (tag: string) => `hb-n01-${tag}-${process.pid}-${randomBytes(4).toString('hex')}`

/** Minimal raw socket reader for verifying exact wire frames (including 0.2.15 compatibility). */
class RawSocket {
  #buf = Buffer.alloc(0)
  #closed = false
  readonly closed: Promise<void>
  private constructor(readonly socket: Socket) {
    socket.on('error', () => undefined)
    socket.on('data', chunk => { this.#buf = Buffer.concat([this.#buf, chunk]) })
    this.closed = new Promise<void>(resolve => socket.once('close', () => { this.#closed = true; resolve() }))
  }
  static connect(alias: string): Promise<RawSocket> {
    return new Promise((resolve, reject) => {
      const socket = createConnection(resolveLocalLinkPath(alias))
      socket.once('connect', () => {
        const raw = new RawSocket(socket)
        cleanups.push(() => socket.destroy())
        resolve(raw)
      })
      socket.once('error', reject)
    })
  }
  async frame(ms = 4000): Promise<Buffer> {
    for (const end = Date.now() + ms; Date.now() < end;) {
      if (this.#buf.length >= 4) {
        const len = this.#buf.readUInt32BE(0)
        if (this.#buf.length >= 4 + len) {
          const payload = this.#buf.subarray(4, 4 + len)
          this.#buf = this.#buf.subarray(4 + len)
          return payload
        }
      }
      if (this.#closed) throw Error('SOCKET_CLOSED')
      await sleep(5)
    }
    throw Error('FRAME_TIMEOUT')
  }
  send(payload: Buffer) {
    const head = Buffer.alloc(4)
    head.writeUInt32BE(payload.length, 0)
    this.socket.write(Buffer.concat([head, payload]))
  }
  sendJson(value: unknown) {
    this.send(Buffer.from(JSON.stringify(value), 'utf8'))
  }
  destroy() {
    this.socket.destroy()
  }
}

/** Strict 0.2.15 wire client (hb-local-link/1 and hb-local-link/1+device): no 0.2.16 additions. */
async function legacy0215Handshake(alias: string, deviceKey?: Buffer) {
  const raw = await RawSocket.connect(alias)
  const opening = JSON.parse((await raw.frame()).toString('utf8')) as { t: string; v: number; c: string }
  expect(opening.t).toBe('commit')
  expect(opening.v).toBe(1)
  const commit = Buffer.from(opening.c, 'base64url')
  const { privateKey, publicKey } = generateKeyPairSync('x25519')
  const pubText = String(publicKey.export({ format: 'jwk' }).x)
  const pub = Buffer.from(pubText, 'base64url')
  const nonce = randomBytes(32)
  raw.sendJson({ t: 'hello', v: 1, pub: pubText, n: nonce.toString('base64url') })
  const reveal = JSON.parse((await raw.frame()).toString('utf8')) as { t: string; v: number; pub: string; n: string }
  expect(reveal.t).toBe('reveal')
  expect(reveal.v).toBe(1)
  const serverPub = Buffer.from(reveal.pub, 'base64url')
  const serverNonce = Buffer.from(reveal.n, 'base64url')
  const expectedCommit = createHash('sha256').update('hb-local-link/1|commit|').update(serverPub).update(serverNonce).digest()
  expect(expectedCommit.equals(commit)).toBe(true)
  const shared = diffieHellman({
    privateKey,
    publicKey: createPublicKey({ key: { kty: 'OKP', crv: 'X25519', x: reveal.pub }, format: 'jwk' }),
  })
  const domain = deviceKey ? 'hb-local-link/1+device' : 'hb-local-link/1'
  const transcript = createHash('sha256')
    .update(`${domain}|transcript|${alias}|`)
    .update(commit).update(pub).update(nonce).update(serverPub).update(serverNonce).digest()
  const ikm = deviceKey ? Buffer.concat([shared, deviceKey]) : shared
  const keys = Buffer.from(hkdfSync('sha256', ikm, transcript, `${domain}|keys`, 64))
  const sas = Buffer.from(hkdfSync('sha256', ikm, transcript, `${domain}|code`, 8))
  const code = (sas.readBigUInt64BE(0) % 1_000_000n).toString().padStart(6, '0')
  const c2s = keys.subarray(0, 32)
  const s2c = keys.subarray(32)
  let sendSeq = 0n
  let recvSeq = 0n
  const iv = (seq: bigint) => { const b = Buffer.alloc(12); b.writeBigUInt64BE(seq, 4); return b }
  const sendSealed = (msg: unknown) => {
    const cipher = createCipheriv('aes-256-gcm', c2s, iv(sendSeq++), { authTagLength: 16 })
    raw.send(Buffer.concat([cipher.update(Buffer.from(JSON.stringify(msg), 'utf8')), cipher.final(), cipher.getAuthTag()]))
  }
  const recvSealed = async () => {
    const frame = await raw.frame()
    const decipher = createDecipheriv('aes-256-gcm', s2c, iv(recvSeq++), { authTagLength: 16 })
    decipher.setAuthTag(frame.subarray(frame.length - 16))
    return JSON.parse(Buffer.concat([decipher.update(frame.subarray(0, frame.length - 16)), decipher.final()]).toString('utf8')) as Record<string, unknown>
  }
  sendSealed({ t: 'ready' })
  return { raw, code, sendSealed, recvSealed }
}

async function setupDesktop() {
  const db = new JobStore(':memory:')
  const fixture: DesktopFixture = await createDesktopFixture(async (host, studio) => {
    await host.plugin({
      inject: ['llm', 'agents', 'typert', 'typertGateway', 'connection', 'sessions'],
      apply(ctx) { installDesktop(ctx, studio, db) },
    })
  })
  cleanups.push(async () => { await fixture.close(); db.close() })
  const panel = async (action: PanelAction = { kind: 'read' }) =>
    parseView(await request(fixture.client, fixture.sessionId, action), fixture.sessionId) as BridgeView & { lastLink?: { reason: string } }
  const enable = async () => (await panel({ kind: 'enable', alias: 'n01-' + randomUUID().slice(0, 8) })).alias
  return { fixture, db, panel, enable }
}

describe('N01-1 busy pairing prompt and code isolation', () => {
  it('returns busy immediately without a phantom code, and the squatter cannot be approved with T3\'s code', async () => {
    const { panel, enable } = await setupDesktop()
    const alias = await enable()

    let squatterCode = ''
    let squatterClosed = false
    const squatterConn = connectLocal({ name: alias, onCode: c => { squatterCode = c }, timeoutMs: 15_000 })
    squatterConn.then(c => c.close(), () => { squatterClosed = true })
    await until(async () => (await panel()).pending !== undefined)
    const squatterPrompt = (await panel()).pending!
    expect(squatterPrompt.code).toBe(squatterCode)

    // T3 DesktopClient receives busy directly with no code that is absent from the panel.
    const c = new DesktopClient('simulation')
    cleanups.push(() => c.close())
    const offer = await c.handle({ kind: 'pair', alias }) as ClientState
    expect(offer).toMatchObject({
      paired: false,
      pending: false,
      error: 'E_LINK_BUSY',
      ended: { reason: 'busy' },
      message: '另一个配对在等本人确认，请稍后再试。',
    })
    expect(offer.code).toBeUndefined()

    // Even a raw/0.2.15 client that computes its own code gets encrypted bye(busy) and its code never matches the panel.
    const legacySecond = await legacy0215Handshake(alias)
    expect(legacySecond.code).not.toBe(squatterPrompt.code)
    expect(await legacySecond.recvSealed()).toEqual({ t: 'bye', reason: 'busy' })

    // A mismatched pairing id cannot approve the squatter's prompt.
    await expect(panel({ kind: 'pair', id: randomUUID(), accept: true, allowSend: true })).rejects.toThrow()
    expect((await panel()).pending).toEqual(squatterPrompt)

    // Rejecting the squatter clears the slot; T3 can then pair and only its own code appears on the panel.
    await panel({ kind: 'pair', id: squatterPrompt.id, accept: false, allowSend: false })
    await until(() => squatterClosed)
    const freshOffer = await c.handle({ kind: 'pair', alias }) as ClientState
    expect(freshOffer.pending).toBe(true)
    expect(freshOffer.code).toMatch(/^\d{6}$/)
    expect(freshOffer.code).not.toBe(squatterCode)
    await until(async () => (await panel()).pending?.code === freshOffer.code)
    const t3Prompt = (await panel()).pending!
    await panel({ kind: 'pair', id: t3Prompt.id, accept: true, allowSend: false })
    await until(async () => (await c.handle({ kind: 'connection' }) as ClientState).paired)

    // While T3 is paired, another pairing attempt also gets busy without disturbing T3.
    const third = new DesktopClient('simulation')
    cleanups.push(() => third.close())
    const thirdOffer = await third.handle({ kind: 'pair', alias }) as ClientState
    expect(thirdOffer).toMatchObject({ paired: false, pending: false, error: 'E_LINK_BUSY', ended: { reason: 'busy' } })
    expect(thirdOffer.code).toBeUndefined()
    expect(await c.handle({ kind: 'connection' })).toMatchObject({ paired: true })
  })
})

describe('N01-2 hello deadline and busy rejection when pending slots are genuinely occupied', () => {
  it('drops a silent connection after 2 s (not 10 s), while a peer that sends hello within 2 s keeps the 10 s handshake window', { timeout: 10_000 }, async () => {
    const name = linkName('hello2s')
    const server = await listenLocal({ name, onPair: async () => true, handle: async () => 'ok' })
    cleanups.push(() => server.close())

    const started = Date.now()
    const silent = await RawSocket.connect(name)
    await silent.frame() // commit
    await silent.closed
    const elapsed = Date.now() - started
    expect(elapsed).toBeGreaterThanOrEqual(1700)
    expect(elapsed).toBeLessThan(4500)

    // A peer that sends hello promptly gets more than 2 s before sending E{ready}.
    const slowReady = await RawSocket.connect(name)
    const opening = JSON.parse((await slowReady.frame()).toString('utf8')) as { c: string }
    const commit = Buffer.from(opening.c, 'base64url')
    const { privateKey, publicKey } = generateKeyPairSync('x25519')
    const pubText = String(publicKey.export({ format: 'jwk' }).x)
    const nonce = randomBytes(32)
    slowReady.sendJson({ t: 'hello', v: 1, pub: pubText, n: nonce.toString('base64url') })
    const reveal = JSON.parse((await slowReady.frame()).toString('utf8')) as { pub: string; n: string }
    await sleep(2300) // past the 2 s hello timeout, still well inside the 10 s handshake timeout
    const shared = diffieHellman({
      privateKey,
      publicKey: createPublicKey({ key: { kty: 'OKP', crv: 'X25519', x: reveal.pub }, format: 'jwk' }),
    })
    const transcript = createHash('sha256')
      .update(`hb-local-link/1|transcript|${name}|`)
      .update(commit).update(Buffer.from(pubText, 'base64url')).update(nonce)
      .update(Buffer.from(reveal.pub, 'base64url')).update(Buffer.from(reveal.n, 'base64url')).digest()
    const keys = Buffer.from(hkdfSync('sha256', shared, transcript, 'hb-local-link/1|keys', 64))
    const cipher = createCipheriv('aes-256-gcm', keys.subarray(0, 32), Buffer.alloc(12), { authTagLength: 16 })
    slowReady.send(Buffer.concat([cipher.update(Buffer.from(JSON.stringify({ t: 'ready' }))), cipher.final(), cipher.getAuthTag()]))
    const acceptFrame = await slowReady.frame()
    const decipher = createDecipheriv('aes-256-gcm', keys.subarray(32), Buffer.alloc(12), { authTagLength: 16 })
    decipher.setAuthTag(acceptFrame.subarray(acceptFrame.length - 16))
    const accept = JSON.parse(Buffer.concat([decipher.update(acceptFrame.subarray(0, acceptFrame.length - 16)), decipher.final()]).toString('utf8')) as { t: string }
    expect(accept.t).toBe('accept')
  })

  it('replies busy when all maxPending slots already completed hello and are awaiting approval', async () => {
    const name = linkName('fullpending')
    let awaiting = 0
    const server = await listenLocal({
      name,
      onPair: () => { awaiting++; return new Promise<boolean>(() => undefined) },
      handle: async () => 'ok',
    }, { maxPending: 2 })
    cleanups.push(() => server.close())

    const first = connectLocal({ name, onCode: () => undefined, timeoutMs: 10_000 })
    const second = connectLocal({ name, onCode: () => undefined, timeoutMs: 10_000 })
    first.catch(() => undefined)
    second.catch(() => undefined)
    await until(() => awaiting === 2)

    const thirdErr = await connectLocal({ name, onCode: () => undefined, timeoutMs: 4000 }).then(
      () => { throw Error('expected busy') },
      (e: LocalLinkError) => e,
    )
    expect(thirdErr.code).toBe('E_LINK_BUSY')
    expect(thirdErr.reason).toBe('busy')
  })

  it('sends a clear-text busy bye when an idle pre-hello socket is evicted', async () => {
    const name = linkName('evictbye')
    const server = await listenLocal({ name, onPair: async () => true, handle: async () => 'ok' }, { maxPending: 1 })
    cleanups.push(() => server.close())

    const idle = await RawSocket.connect(name)
    expect(JSON.parse((await idle.frame()).toString('utf8')).t).toBe('commit')

    const real = await connectLocal({ name, onCode: () => undefined, timeoutMs: 4000 })
    cleanups.push(() => real.close())
    expect(await real.request('ping')).toBe('ok')

    const bye = JSON.parse((await idle.frame()).toString('utf8')) as { t: string; v: number; reason: string }
    expect(bye).toEqual({ t: 'bye', v: 1, reason: 'busy' })
  })

  it('protects a young in-flight handshake from eviction and never evicts an awaiting peer', async () => {
    const name = linkName('c06guard')
    const key = randomBytes(32)
    let awaitingResolve: ((ok: boolean) => void) | undefined
    const server = await listenLocal({
      name,
      deviceKey: key,
      onPair: () => new Promise<boolean>(resolve => {
        if (!awaitingResolve) awaitingResolve = resolve
        else resolve(true)
      }),
      handle: async () => 'ok',
    }, { maxPending: 2 })
    cleanups.push(() => server.close())

    // Slot 1: an authenticated peer awaiting owner confirmation (must never be evicted).
    const awaitingConn = connectLocal({ name, deviceKey: key, onCode: () => undefined, timeoutMs: 10_000 })
    await until(() => awaitingResolve !== undefined)

    // Slot 2: a legitimate client that pauses 80 ms (< 250 ms grace) after commit before finishing.
    const slowLegit = await RawSocket.connect(name)
    const opening = JSON.parse((await slowLegit.frame()).toString('utf8')) as { c: string }
    // Flood while slowLegit is still young (< 250 ms): slowLegit must NOT be evicted.
    const flooders = await Promise.all(Array.from({ length: 4 }, () => RawSocket.connect(name)))
    await sleep(80)
    const commit = Buffer.from(opening.c, 'base64url')
    const { privateKey, publicKey } = generateKeyPairSync('x25519')
    const pubText = String(publicKey.export({ format: 'jwk' }).x)
    const nonce = randomBytes(32)
    slowLegit.sendJson({ t: 'hello', v: 1, pub: pubText, n: nonce.toString('base64url') })
    const reveal = JSON.parse((await slowLegit.frame()).toString('utf8')) as { pub: string; n: string }
    const shared = diffieHellman({
      privateKey,
      publicKey: createPublicKey({ key: { kty: 'OKP', crv: 'X25519', x: reveal.pub }, format: 'jwk' }),
    })
    const transcript = createHash('sha256')
      .update(`hb-local-link/1+device|transcript|${name}|`)
      .update(commit).update(Buffer.from(pubText, 'base64url')).update(nonce)
      .update(Buffer.from(reveal.pub, 'base64url')).update(Buffer.from(reveal.n, 'base64url')).digest()
    const keys = Buffer.from(hkdfSync('sha256', Buffer.concat([shared, key]), transcript, 'hb-local-link/1+device|keys', 64))
    const cipher = createCipheriv('aes-256-gcm', keys.subarray(0, 32), Buffer.alloc(12), { authTagLength: 16 })
    slowLegit.send(Buffer.concat([cipher.update(Buffer.from(JSON.stringify({ t: 'ready' }))), cipher.final(), cipher.getAuthTag()]))
    const acceptFrame = await slowLegit.frame()
    const decipher = createDecipheriv('aes-256-gcm', keys.subarray(32), Buffer.alloc(12), { authTagLength: 16 })
    decipher.setAuthTag(acceptFrame.subarray(acceptFrame.length - 16))
    const accept = JSON.parse(Buffer.concat([decipher.update(acceptFrame.subarray(0, acceptFrame.length - 16)), decipher.final()]).toString('utf8')) as { t: string }
    expect(accept.t).toBe('accept')

    // Now the awaiting peer can still be approved cleanly (was never evicted by the flooders).
    for (const f of flooders) f.destroy()
    awaitingResolve!(true)
    const conn = await awaitingConn
    cleanups.push(() => conn.close())
    expect(await conn.request('ping')).toBe('ok')
  })

  it('rejects connections beyond the bounded waiting queue with E_LINK_BUSY immediately', async () => {
    const name = linkName('waitcap')
    const server = await listenLocal({ name, onPair: async () => true, handle: async () => 'ok' }, { maxPending: 1 })
    cleanups.push(() => server.close())

    // 1 in peers + 8 in waiting (maxPending * 8 = 8).
    const first = await RawSocket.connect(name)
    expect(JSON.parse((await first.frame()).toString('utf8')).t).toBe('commit')
    const queued = await Promise.all(Array.from({ length: 8 }, () => RawSocket.connect(name)))
    await sleep(30)

    const overflow = await connectLocal({ name, onCode: () => undefined, timeoutMs: 2000 }).then(
      () => { throw Error('expected busy') },
      (e: LocalLinkError) => e,
    )
    expect(overflow.code).toBe('E_LINK_BUSY')
    expect(overflow.reason).toBe('busy')
    for (const s of queued) s.destroy()
  })
})

describe('N01-3 disconnected waits release without disturbing other connections or the job', () => {
  it('closing one remembered connection releases its waits while another peer\'s wait and the running job finish normally', { timeout: 15_000 }, async () => {
    const root = mkdtempSync(join(tmpdir(), 'hb-n01-waits-'))
    const db = new JobStore(join(root, 'job.sqlite'))
    const f = await createDesktopFixture(async () => {})
    cleanups.push(async () => {
      await f.close()
      db.close()
      rmSync(root, { recursive: true, force: true, maxRetries: 3 })
    })
    enrollDevice(root, f.sessionId, true)
    const device = loadDevice(root)!
    const gate = { entered: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() }
    let aborted = 0
    const port: DesktopPort = {
      live: true,
      scope: 'live:',
      agent: {
        inspect: id => ({ available: id === f.sessionId, busy: false, provider: 'smart-flash-live', model: 'flash-1214' }),
        async run(_id, _text, signal) {
          signal.addEventListener('abort', () => { aborted++ }, { once: true })
          gate.entered.resolve()
          await gate.release.promise
          return { stopReason: 'end_turn', text: 'finished-cleanly' }
        },
      },
      route: async () => ({ mode: 'auto' }),
      snapshot: async () => undefined,
    }
    await f.host.plugin({
      inject: ['llm', 'agents', 'sessions', 'typert', 'typertGateway', 'connection'],
      async apply(ctx) {
        const svc = createDesktopHost(ctx, port, db, Date.now, root)
        await svc.restored
      },
    })

    const pipe = devicePipe(device)
    const peerB = await connectLocal({ name: pipe, deviceKey: device.key, onCode: () => undefined, timeoutMs: 4000 })
    cleanups.push(() => peerB.close())

    const ack = await peerB.request({ kind: 'submit', requestId: 'n01-shared', text: 'run' }) as { id: string }
    await gate.entered.promise
    // Peer B parks a wait on the running job.
    const waitB = peerB.request({ kind: 'wait', id: ack.id, until: 'terminal', timeoutMs: 10_000 }, 12_000) as Promise<{ job: { state: string; result?: string } }>

    // Peer A reconnects 8 times, parking 8 waits each time (64 total) and disconnecting.
    for (let cycle = 0; cycle < 8; cycle++) {
      const peerA = await connectLocal({ name: pipe, deviceKey: device.key, onCode: () => undefined, timeoutMs: 4000 })
      for (let i = 0; i < 8; i++) {
        void peerA.request({ kind: 'wait', id: ack.id, until: 'terminal', timeoutMs: 10_000 }, 12_000).catch(() => undefined)
      }
      await sleep(30)
      peerA.close()
      await peerA.closed
    }
    await sleep(150)

    // The job was not aborted, and a fresh wait from a new peer is accepted (not TOO_MANY_SUBSCRIBERS).
    expect(aborted).toBe(0)
    const peerC = await connectLocal({ name: pipe, deviceKey: device.key, onCode: () => undefined, timeoutMs: 4000 })
    cleanups.push(() => peerC.close())
    const waitC = peerC.request({ kind: 'wait', id: ack.id, until: 'terminal', timeoutMs: 10_000 }, 12_000) as Promise<{ job: { state: string; result?: string } }>
    await sleep(100)

    // Release the job: both Peer B's untouched wait and Peer C's fresh wait receive completion.
    gate.release.resolve()
    const [resB, resC] = await Promise.all([waitB, waitC])
    expect(resB.job).toMatchObject({ state: 'completed', result: 'finished-cleanly' })
    expect(resC.job).toMatchObject({ state: 'completed', result: 'finished-cleanly' })
    expect(aborted).toBe(0)
  })
})

describe('N01-4 panel disconnect still reports revoked while disable reports host-closed', () => {
  it('distinguishes panel disconnect (revoked) from bridge disable (host-closed + re-enable next step)', async () => {
    const { panel, enable } = await setupDesktop()
    const alias = await enable()

    const c1 = new DesktopClient('simulation')
    cleanups.push(() => c1.close())
    const offer1 = await c1.handle({ kind: 'pair', alias }) as ClientState
    await until(async () => (await panel()).pending?.code === offer1.code)
    await panel({ kind: 'pair', id: (await panel()).pending!.id, accept: true, allowSend: false })
    await until(async () => (await c1.handle({ kind: 'connection' }) as ClientState).paired)

    await panel({ kind: 'disconnect' })
    await until(async () => !(await c1.handle({ kind: 'connection' }) as ClientState).paired)
    expect((await c1.handle({ kind: 'connection' }) as ClientState).ended?.reason).toBe('revoked')
    expect((await panel()).lastLink?.reason).toBe('revoked')

    // Re-pair and disable: client reports host-closed and health diagnosis points to re-enabling with a new alias.
    const c2 = new DesktopClient('simulation')
    cleanups.push(() => c2.close())
    const offer2 = await c2.handle({ kind: 'pair', alias }) as ClientState
    await until(async () => (await panel()).pending?.code === offer2.code)
    await panel({ kind: 'pair', id: (await panel()).pending!.id, accept: true, allowSend: false })
    await until(async () => (await c2.handle({ kind: 'connection' }) as ClientState).paired)

    await panel({ kind: 'disable' })
    await until(async () => !(await c2.handle({ kind: 'connection' }) as ClientState).paired)
    expect((await c2.handle({ kind: 'connection' }) as ClientState).ended?.reason).toBe('host-closed')
    const health = createDesktopHealth(c2, {
      home: () => '',
      probes: { alive: () => true, bootedAt: () => 0, read: () => undefined },
    })
    expect((await health()).diagnostics).toMatchObject({ state: 'disconnected', next: NEXT.hostClosedLink })
  })
})

describe('N01-5 0.2.15 legacy connector wire compatibility', () => {
  it('a 0.2.15 wire client pairs and serves over manual and remembered links even with 4 silent sockets squatting', async () => {
    const { panel, enable } = await setupDesktop()
    const alias = await enable()

    // 4 silent sockets squatting on the new listener must not block a 0.2.15 client.
    const idle: RawSocket[] = []
    for (let i = 0; i < 4; i++) {
      const s = await RawSocket.connect(alias)
      await s.frame() // commit
      idle.push(s)
    }

    const legacy = await legacy0215Handshake(alias)
    await until(async () => (await panel()).pending?.code === legacy.code)
    await panel({ kind: 'pair', id: (await panel()).pending!.id, accept: true, allowSend: false })
    const accept = await legacy.recvSealed()
    expect(accept).toMatchObject({ t: 'accept', lanes: { control: 16, wait: 8 } })

    const nonce = challenge()
    legacy.sendSealed({ t: 'req', id: 1, body: { kind: 'identity', nonce } })
    const idReply = await legacy.recvSealed()
    expect(idReply.t).toBe('res')
    expect(idReply.ok).toBe(true)
    expect(verifyIdentity(alias, nonce, legacy.code, idReply.body)).toBe(true)

    legacy.sendSealed({ t: 'req', id: 2, body: { kind: 'health' } })
    const healthReply = await legacy.recvSealed()
    expect(healthReply).toMatchObject({ t: 'res', id: 2, ok: true, body: { target: 'desktop', ready: true } })

    // Disabling sends encrypted bye(closing), which 0.2.15 maps to host-closed.
    await panel({ kind: 'disable' })
    expect(await legacy.recvSealed()).toEqual({ t: 'bye', reason: 'closing' })

    // Remembered-device 0.2.15 handshake (hb-local-link/1+device) with existing device file format & pipe name.
    const dir = mkdtempSync(join(tmpdir(), 'hb-n01-0215-dev-'))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }))
    enrollDevice(dir, 'sess-0215', false)
    const dev = loadDevice(dir)!
    const devPipe = devicePipe(dev)
    const devListener = await listenLocal({
      name: devPipe,
      deviceKey: dev.key,
      onPair: async () => true,
      handle: async (_peer, body) => ({ echo: body }),
    })
    cleanups.push(() => devListener.close())
    const legacyDev = await legacy0215Handshake(devPipe, dev.key)
    expect(await legacyDev.recvSealed()).toMatchObject({ t: 'accept' })
    legacyDev.sendSealed({ t: 'req', id: 1, body: { kind: 'health' } })
    expect(await legacyDev.recvSealed()).toEqual({ t: 'res', id: 1, ok: true, body: { echo: { kind: 'health' } } })
  })
})
