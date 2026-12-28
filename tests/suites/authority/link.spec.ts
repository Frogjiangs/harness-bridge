/**
 * B04 · remembered connection across real processes: the grant is enrolled by the real maintenance
 * entry from a real SQLite live store, the host is a separate Node 24 process holding the product
 * DeviceBinding behind the product's device-keyed named pipe (host.ts), and the initiator is the
 * product RememberedClient (in this worker, or as a fresh child process standing in for a
 * restarted T3 connector). The host's ledger counts every frame and every accepted send, so
 * "zero unauthorized sends" and "never re-sent" are counted, not inferred. Every refusal is
 * paired with a positive on the same home.
 */
import {randomBytes} from 'node:crypto'
import {describe, expect, it} from 'vitest'
import type {Command} from '../../../src/protocol.ts'
import {connectLocal} from '../../../src/local-link.ts'
import {RememberedClient} from '../../../src/remembered-client.ts'
import {devicePipe, loadDevice, type Device} from '../../../src/remembered-device.ts'
import {
  clientProcess,
  count,
  ledger,
  liveJob,
  liveStore,
  ownerDevice,
  recordBytes,
  refusal,
  sends,
  sleep,
  submitsReceived,
  suite,
  until,
  useHome,
  writeRecord,
  type Home,
} from './kit.ts'

const s = suite()

/** Enrol through the real maintenance entry from a completed live job of `sess-A`. */
async function enrol(h: Home, access: '--allow-send' | '--read-only' = '--allow-send'): Promise<Device> {
  liveStore(h, [liveJob('job-1', 'sess-A'), liveJob('job-2', 'sess-B')])
  const result = await ownerDevice(h, 'remember', 'job-1', access)
  expect(result.json, result.stderr).toEqual({remembered: true, allowSend: access === '--allow-send', changed: true})
  return loadDevice(h.dir) as Device
}
/** A second holder of a key: an old connector that kept it, or anyone who copied it. */
const holder = (device: Device, key: Uint8Array | null = device.key) =>
  connectLocal({name: devicePipe(device), ...(key ? {deviceKey: key} : {}), onCode: () => undefined, timeoutMs: 4_000})
const submit = (requestId: string): Command => ({kind: 'submit', requestId, text: 'test text ' + requestId})
const asked = (h: Home, pid?: number) => count(h, 'pair-asked', (e) => pid === undefined || e.pid === pid)
const accepted = (h: Home) => count(h, 'pair', (e) => e.ok === true)

describe('B04 remembered link · baseline positives', () => {
  it('opens on demand from the record, reports the real scope, sends exactly once', async () => {
    const h = s.home()
    await enrol(h)
    const {bound} = await s.host(h)
    expect(bound).toBe(true)
    await sleep(300)
    expect(asked(h)).toBe(0) // nothing connects by itself

    useHome(h)
    const client = new RememberedClient() // public default: directory from DSH_HOME
    expect(client.dir).toBe(h.dir)
    expect(await client.handle({kind: 'connection'})).toMatchObject({
      paired: true, remembered: true, allowSend: true, target: 'desktop', simulation: false, mode: 'subscription',
    })
    expect(await client.handle(submit('r-1'))).toEqual({id: 'r-1', state: 'queued'})
    expect(await client.handle({kind: 'status', id: 'r-1'})).toEqual({id: 'r-1', state: 'queued'})
    expect(sends(h)).toBe(1)
    expect(submitsReceived(h, 'r-1')).toBe(1)
    expect(accepted(h)).toBe(1) // one channel, reused
    client.close()
  })

  it('a read-only grant reads but never sends', async () => {
    const h = s.home()
    await enrol(h, '--read-only')
    await s.host(h)
    const client = new RememberedClient(h.dir)
    expect(await client.handle({kind: 'health'})).toMatchObject({paired: true, remembered: true, allowSend: false})
    expect(await refusal(client.handle(submit('r-1')))).toMatchObject({code: 'E_LINK_REMOTE', message: 'READ_ONLY'})
    expect(sends(h)).toBe(0)
    // Positive on the same grant: a read reaches the host and is answered.
    expect(await refusal(client.handle({kind: 'status', id: 'r-1'}))).toMatchObject({code: 'E_LINK_REMOTE', message: 'UNKNOWN_JOB'})
    expect(count(h, 'recv', (e) => e.kind === 'status')).toBe(1)
    client.close()
  })

  it('nobody without the enrolled key reaches the owner prompt or a frame', async () => {
    const h = s.home()
    const device = await enrol(h)
    await s.host(h)
    expect(await refusal(holder(device, null))).toMatchObject({code: 'E_LINK_PROTOCOL', reason: 'device-key'})
    expect(await refusal(holder(device, randomBytes(32)))).toMatchObject({code: 'E_LINK_PROTOCOL', reason: 'device-key'})
    expect(asked(h)).toBe(0)
    const own = await holder(device)
    expect(await own.request({kind: 'health'})).toMatchObject({write: true})
    own.close()
  })

  it('a deployment that accepts remote authorities, or serves beyond loopback, binds nothing', async () => {
    for (const options of [{connection: {allowsRemoteAuthorities: true}}, {connection: null}, {connection: {}}, {webServerHost: '0.0.0.0'}, {webServerHost: '192.168.1.20'}]) {
      const h = s.home()
      await enrol(h)
      const {bound} = await s.host(h, options)
      expect(bound, JSON.stringify(options)).toBe(false)
      const client = new RememberedClient(h.dir)
      expect(await client.handle({kind: 'connection'})).toMatchObject({paired: false, allowSend: false, error: 'LINK_UNAVAILABLE'})
    }
    const h = s.home()
    await enrol(h)
    expect((await s.host(h, {webServerHost: '127.0.0.1'})).bound).toBe(true)
    expect(await new RememberedClient(h.dir).handle({kind: 'connection'})).toMatchObject({paired: true, allowSend: true})
  })
})

describe('B04 remembered link · a simulated or mismatched peer is not taken for the remembered desktop', () => {
  const impostors = [{simulation: true}, {mode: 'api'}, {target: 'acp'}, {write: false}]
  for (const health of impostors) {
    it(`a key-holding peer reporting ${JSON.stringify(health)} is dropped on the probe and gets nothing after`, async () => {
      const h = s.home()
      await enrol(h)
      await s.host(h, {health})
      const client = new RememberedClient(h.dir)
      expect(await client.handle({kind: 'connection'})).toMatchObject({paired: false, allowSend: false, error: 'LINK_UNAVAILABLE'})
      expect(await refusal(client.handle(submit('r-1')))).toMatchObject({message: 'UNEXPECTED_PEER'})
      expect(await refusal(client.handle(submit('r-2')))).toMatchObject({message: 'UNEXPECTED_PEER'})
      expect(submitsReceived(h)).toBe(0)
      expect(count(h, 'recv', (e) => e.kind !== 'health')).toBe(0)
      client.close()
    })
  }

  it('positive: the honest peer passes the same probe', async () => {
    const h = s.home()
    await enrol(h)
    await s.host(h)
    const client = new RememberedClient(h.dir)
    expect(await client.handle({kind: 'connection'})).toMatchObject({paired: true, allowSend: true, simulation: false, mode: 'subscription'})
    client.close()
  })

  it('checks the peer before handing off the first submit on a fresh channel', async () => {
    const h = s.home()
    await enrol(h)
    await s.host(h, {health: {simulation: true}})
    const client = new RememberedClient(h.dir)
    expect(await refusal(client.handle(submit('r-1')))).toMatchObject({message:'UNEXPECTED_PEER'})
    expect(sends(h)).toBe(0)
    expect(await client.handle({kind: 'connection'})).toMatchObject({paired: false, allowSend:false})
    expect(await refusal(client.handle(submit('r-2')))).toMatchObject({message: 'UNEXPECTED_PEER'})
    expect(submitsReceived(h)).toBe(0)
    expect(count(h, 'recv', (e) => e.kind !== 'health')).toBe(0)
    client.close()
  })
})

describe('B04 remembered link · revoked or damaged records never let anything through', () => {
  it('forget while DSH runs: the client stops at once, an open holder is refused frame by frame, a new one at pairing', async () => {
    const h = s.home()
    const device = await enrol(h)
    const {host} = await s.host(h)
    const client = new RememberedClient(h.dir)
    expect(await client.handle(submit('r-1'))).toMatchObject({id: 'r-1'})
    const early = await holder(device)
    expect(await early.request({kind: 'health'})).toMatchObject({write: true})

    expect((await ownerDevice(h, 'forget')).json).toEqual({remembered: false})
    const frames = count(h, 'recv')
    const handshakes = asked(h)
    expect(await refusal(client.handle(submit('r-2')))).toMatchObject({message: 'PAIR_REQUIRED'})
    expect(await client.handle({kind: 'connection'})).toMatchObject({paired: false, remembered: false, allowSend: false})
    expect(count(h, 'recv')).toBe(frames)
    expect(asked(h)).toBe(handshakes)

    expect(await refusal(early.request(submit('r-3')))).toMatchObject({code: 'E_LINK_REMOTE', message: 'E_LINK_REVOKED'})
    expect(await refusal(holder(device))).toMatchObject({code: 'E_LINK_REJECTED'})
    expect(await host.state()).toEqual({current: false, write: true})
    expect(sends(h)).toBe(1)
    expect(count(h, 'refused', (e) => e.requestId === 'r-3' && e.why === 'E_LINK_REVOKED')).toBe(1)
    early.close()

    // Positive: the owner re-enrols, DSH restarts, the same connector sends again (once).
    await host.stop()
    expect((await ownerDevice(h, 'remember', 'job-1', '--allow-send')).json).toMatchObject({changed: true})
    await s.host(h)
    expect(await client.handle(submit('r-4'))).toMatchObject({id: 'r-4'})
    expect(sends(h)).toBe(2)
    expect(submitsReceived(h, 'r-2')).toBe(0)
    client.close()
  })

  it('revoke from the host side: record gone, open peers refused, nothing sent', async () => {
    const h = s.home()
    const device = await enrol(h)
    const {host} = await s.host(h)
    const client = new RememberedClient(h.dir)
    expect(await client.handle({kind: 'connection'})).toMatchObject({paired: true, allowSend: true})
    const early = await holder(device)
    const original = recordBytes(h) as Buffer
    await host.send({t: 'revoke'})
    expect(recordBytes(h)).toBeUndefined()
    expect((await ownerDevice(h, 'status')).json).toEqual({remembered: false, allowSend: false})
    expect(await refusal(client.handle(submit('r-1')))).toMatchObject({message: 'PAIR_REQUIRED'})
    expect(await refusal(early.request(submit('r-2')))).toMatchObject({code: 'E_LINK_REMOTE', message: 'E_LINK_REVOKED'})
    // Even the identical record written back does not revive the withdrawn binding.
    writeRecord(h, original)
    expect(await host.state()).toEqual({current: false, write: true})
    expect(await refusal(client.handle(submit('r-3')))).toMatchObject({code: 'E_LINK_REJECTED'})
    expect(await refusal(holder(device))).toMatchObject({code: 'E_LINK_REJECTED'})
    expect(submitsReceived(h)).toBe(1) // only r-2, refused by authorize()
    expect(sends(h)).toBe(0)
    early.close()
    // Positive: a DSH restart over that record honours it again.
    await host.stop()
    await s.host(h)
    expect(await client.handle(submit('r-4'))).toMatchObject({id: 'r-4'})
    expect(sends(h)).toBe(1)
    client.close()
  })

  it('a grant replaced while DSH runs is not carried by the open channel', async () => {
    const h = s.home()
    await enrol(h)
    const {host} = await s.host(h)
    const client = new RememberedClient(h.dir)
    expect(await client.handle(submit('r-1'))).toMatchObject({id: 'r-1'})

    await ownerDevice(h, 'forget')
    expect((await ownerDevice(h, 'remember', 'job-2', '--read-only')).json).toMatchObject({changed: true})
    const frames = count(h, 'recv')
    expect(await refusal(client.handle(submit('r-2')))).toMatchObject({message: 'E_LINK_REVOKED'})
    expect(count(h, 'recv')).toBe(frames)
    // The old channel is dropped (not permanently detached): no frame or handshake touches the
    // old host; until DSH restarts on the new grant's pipe, calls fail as unavailable.
    const handshakes = asked(h)
    expect(await refusal(client.handle(submit('r-3')))).toMatchObject({code: 'E_LINK_UNAVAILABLE'})
    expect(await client.handle({kind: 'connection'})).toMatchObject({paired: false, allowSend: false})
    expect(asked(h)).toBe(handshakes)
    expect(count(h, 'recv')).toBe(frames)
    expect(await host.state()).toEqual({current: false, write: true})
    expect(sends(h)).toBe(1)

    // Positive: after a DSH restart the same connector re-verifies the new read-only grant and still cannot send.
    await host.stop()
    await s.host(h)
    expect(await client.handle({kind: 'connection'})).toMatchObject({paired: true, allowSend: false})
    expect(await refusal(client.handle(submit('r-4')))).toMatchObject({message: 'READ_ONLY'})
    expect(sends(h)).toBe(1)
    client.close()
  })

  it('a damaged or key-tampered record fails closed on both ends; the exact record restored works again', async () => {
    const h = s.home()
    const device = await enrol(h)
    await s.host(h)
    const client = new RememberedClient(h.dir)
    expect(await client.handle(submit('r-1'))).toMatchObject({id: 'r-1'})
    const original = recordBytes(h) as Buffer

    writeRecord(h, original.subarray(0, original.length - 5))
    expect(await refusal(client.handle(submit('r-2')))).toMatchObject({message: 'PAIR_REQUIRED'})
    expect(await client.handle({kind: 'health'})).toMatchObject({paired: false, remembered: false, allowSend: false})
    expect(await refusal(holder(device))).toMatchObject({code: 'E_LINK_REJECTED'})

    const tampered = {...(JSON.parse(original.toString('utf8')) as object), key: randomBytes(32).toString('base64url')}
    writeRecord(h, tampered)
    expect(await refusal(client.handle(submit('r-3')))).toMatchObject({code: 'E_LINK_PROTOCOL', reason: 'device-key'})
    expect(await client.handle({kind: 'connection'})).toMatchObject({paired: false, allowSend: false, error: 'LINK_UNAVAILABLE'})
    expect(await refusal(holder(device))).toMatchObject({code: 'E_LINK_REJECTED'})
    expect(submitsReceived(h)).toBe(1)
    expect(sends(h)).toBe(1)

    writeRecord(h, original)
    expect(await client.handle(submit('r-4'))).toMatchObject({id: 'r-4'})
    expect(sends(h)).toBe(2)
    client.close()
  })

  it('a read-only record edited to write:true while DSH runs gains nothing', async () => {
    const h = s.home()
    const device = await enrol(h, '--read-only')
    await s.host(h)
    const original = recordBytes(h) as Buffer
    writeRecord(h, {...(JSON.parse(original.toString('utf8')) as object), write: true})
    const client = new RememberedClient(h.dir)
    expect(await client.handle({kind: 'connection'})).toMatchObject({paired: false, allowSend: false})
    expect(await refusal(client.handle(submit('r-1')))).toMatchObject({code: 'E_LINK_REJECTED'})
    expect(await refusal(holder(device))).toMatchObject({code: 'E_LINK_REJECTED'})
    expect(submitsReceived(h)).toBe(0)
    expect(sends(h)).toBe(0)
    // Positive: the record as enrolled is honoured, read-only.
    writeRecord(h, original)
    const honest = new RememberedClient(h.dir)
    expect(await honest.handle({kind: 'connection'})).toMatchObject({paired: true, allowSend: false})
    honest.close()
  })
})

describe('B04 remembered link · the initiator never re-sends after a failure', () => {
  it('host died after taking the submit: one send, no auto-reconnect, the next command consults the id', async () => {
    const h = s.home()
    await enrol(h)
    const {host} = await s.host(h)
    const client = new RememberedClient(h.dir)
    expect(await client.handle({kind: 'health'})).toMatchObject({paired: true})
    await host.fault('exit')
    expect((await refusal(client.handle(submit('r-1')))).code).toBe('E_LINK_CLOSED')
    await host.exited
    expect(submitsReceived(h, 'r-1')).toBe(1)

    const {host: again} = await s.host(h)
    await sleep(500)
    expect(asked(h, again.child.pid)).toBe(0) // no keep-alive, no replay
    expect(await refusal(client.handle({kind: 'status', id: 'r-1'}))).toMatchObject({message: 'UNKNOWN_JOB'})
    expect(asked(h, again.child.pid)).toBe(1)
    expect(submitsReceived(h, 'r-1')).toBe(1)
    expect(sends(h)).toBe(1)
    client.close()
  })

  it('host failed the submit: reported once, never retried, the job is found by its id', async () => {
    const h = s.home()
    await enrol(h)
    const {host} = await s.host(h)
    const client = new RememberedClient(h.dir)
    await host.fault('throw')
    expect(await refusal(client.handle(submit('r-1')))).toMatchObject({code: 'E_LINK_REMOTE', message: 'HOST_FAILED', remoteCode: 'HOST_FAILED'})
    await sleep(300)
    expect(submitsReceived(h, 'r-1')).toBe(1)
    expect(await client.handle({kind: 'status', id: 'r-1'})).toMatchObject({id: 'r-1'})
    expect(submitsReceived(h, 'r-1')).toBe(1)
    expect(accepted(h)).toBe(1)
    client.close()
  })

  it('host dropped the peer mid-submit: not re-sent; the next command opens a new channel and consults the id', async () => {
    const h = s.home()
    await enrol(h)
    const {host} = await s.host(h)
    const client = new RememberedClient(h.dir)
    await host.fault('revoke-peer')
    expect(await refusal(client.handle(submit('r-1')))).toMatchObject({code: 'E_LINK_REVOKED', reason: 'revoked'})
    await sleep(300)
    expect(submitsReceived(h, 'r-1')).toBe(1)
    expect(await client.handle({kind: 'status', id: 'r-1'})).toMatchObject({id: 'r-1'})
    expect(accepted(h)).toBe(2)
    expect(submitsReceived(h, 'r-1')).toBe(1)
    client.close()
  })

  it('a submit that timed out is not re-sent and the channel stays usable', {timeout: 60_000}, async () => {
    const h = s.home()
    await enrol(h)
    const {host} = await s.host(h)
    const client = new RememberedClient(h.dir)
    await host.fault('hang')
    const started = Date.now()
    expect((await refusal(client.handle(submit('r-1')))).code).toBe('E_LINK_TIMEOUT')
    expect(Date.now() - started).toBeGreaterThanOrEqual(19_000)
    expect(submitsReceived(h, 'r-1')).toBe(1)
    expect(await client.handle({kind: 'status', id: 'r-1'})).toMatchObject({id: 'r-1'})
    expect(submitsReceived(h, 'r-1')).toBe(1)
    expect(accepted(h)).toBe(1)
    client.close()
  })

  it('with DSH stopped a submit fails at once and is not sent when DSH returns', async () => {
    const h = s.home()
    await enrol(h)
    const client = new RememberedClient(h.dir)
    expect(await client.handle({kind: 'connection'})).toMatchObject({paired: false, remembered: true, allowSend: false, error: 'LINK_UNAVAILABLE'})
    expect(await refusal(client.handle(submit('r-1')))).toMatchObject({code: 'E_LINK_UNAVAILABLE'})
    await s.host(h)
    await sleep(500)
    expect(asked(h)).toBe(0)
    expect(await client.handle({kind: 'connection'})).toMatchObject({paired: true, allowSend: true})
    expect(submitsReceived(h)).toBe(0)
    client.close()
  })

  it('concurrent first commands share one handshake and each submit arrives once', async () => {
    const h = s.home()
    await enrol(h)
    await s.host(h)
    const client = new RememberedClient(h.dir)
    const ids = ['r-1', 'r-2', 'r-3', 'r-4']
    const replies = await Promise.all(ids.map((id) => client.handle(submit(id))))
    expect(replies.map((r) => (r as {id: string}).id)).toEqual(ids)
    expect(asked(h)).toBe(1)
    for (const id of ids) expect(submitsReceived(h, id)).toBe(1)
    client.close()
  })
})

describe('B04 remembered link · after a stop no old permission is carried', () => {
  it('after disconnect this connector holds no permission, even with the grant on disk', async () => {
    const h = s.home()
    await enrol(h)
    await s.host(h)
    const client = new RememberedClient(h.dir)
    expect(await client.handle({kind: 'connection'})).toMatchObject({paired: true, allowSend: true})
    expect(await client.handle({kind: 'disconnect'})).toEqual({
      target: 'desktop', simulation: false, mode: 'subscription', pending: false, paired: false, allowSend: false, remembered: true,
    })
    await until(() => count(h, 'disconnect') === 1)
    expect(ledger(h).find((e) => e.t === 'disconnect')?.reason).toBe('client-closed')
    const handshakes = asked(h)
    expect(await refusal(client.handle(submit('r-1')))).toMatchObject({message: 'PAIR_REQUIRED'})
    expect(await client.handle({kind: 'health'})).toMatchObject({paired: false, ready: false, allowSend: false})
    expect(await refusal(client.handle({kind: 'pair', alias: 't3-test'}))).toMatchObject({message: 'PAIR_REQUIRED',code:'DEVICE_DETACHED'})
    expect(asked(h)).toBe(handshakes)
    expect(submitsReceived(h)).toBe(0)

    // Positive: a restarted connector process uses the same grant again, without pairing.
    const restarted = await clientProcess(h, [{kind: 'connection'}, submit('r-2')])
    expect(restarted.defaultDir).toBe(true)
    expect(restarted.results[0]).toMatchObject({ok: true, value: {paired: true, allowSend: true}})
    expect(restarted.results[1]).toMatchObject({ok: true, value: {id: 'r-2'}})
    expect(sends(h)).toBe(1)
  })

  it('a channel that finishes opening after stop is dropped before any frame', async () => {
    const h = s.home()
    await enrol(h)
    await s.host(h, {pairDelayMs: 800})
    const client = new RememberedClient(h.dir)
    const pending = refusal(client.handle(submit('r-1')))
    await until(() => asked(h) === 1)
    client.close()
    expect((await pending).message).toBe('E_LINK_REVOKED')
    await until(() => count(h, 'disconnect') === 1)
    expect(accepted(h)).toBe(1) // the host did accept the handshake ...
    expect(count(h, 'recv')).toBe(0) // ... but not one frame followed
    expect(sends(h)).toBe(0)
  })

  it('a DSH stop ends the channel; what comes back is only what the record says now', async () => {
    const h = s.home()
    await enrol(h)
    const {host} = await s.host(h)
    const client = new RememberedClient(h.dir)
    expect(await client.handle(submit('r-1'))).toMatchObject({id: 'r-1'})
    await host.stop()
    expect(await client.handle({kind: 'connection'})).toMatchObject({paired: false, ready: false, allowSend: false, error: 'LINK_UNAVAILABLE'})
    expect(await refusal(client.handle(submit('r-2')))).toMatchObject({code: 'E_LINK_UNAVAILABLE'})

    // While DSH is stopped the owner narrows the grant to read-only.
    await ownerDevice(h, 'forget')
    expect((await ownerDevice(h, 'remember', 'job-1', '--read-only')).json).toMatchObject({allowSend: false, changed: true})
    await s.host(h)
    expect(await client.handle({kind: 'connection'})).toMatchObject({paired: true, allowSend: false})
    expect(await refusal(client.handle(submit('r-3')))).toMatchObject({message: 'READ_ONLY'})
    expect(sends(h)).toBe(1)
    expect(submitsReceived(h, 'r-2')).toBe(0)
    client.close()
  })

  it('connector and DSH restarts resume from the record and replay nothing', async () => {
    const h = s.home()
    await enrol(h)
    const {host} = await s.host(h)
    const first = await clientProcess(h, [submit('r-1')])
    expect(first.results[0]).toMatchObject({ok: true, value: {id: 'r-1'}})
    const second = await clientProcess(h, [{kind: 'connection'}, {kind: 'status', id: 'r-1'}])
    expect(second.results).toMatchObject([
      {ok: true, value: {paired: true, remembered: true, allowSend: true}},
      {ok: true, value: {id: 'r-1'}},
    ])
    await host.stop()
    await s.host(h)
    const third = await clientProcess(h, [{kind: 'connection'}])
    expect(third.results[0]).toMatchObject({ok: true, value: {paired: true, allowSend: true}})
    expect(submitsReceived(h, 'r-1')).toBe(1)
    expect(sends(h)).toBe(1)

    // Forgotten between two connector runs: the next run starts with nothing.
    expect((await ownerDevice(h, 'forget')).json).toEqual({remembered: false})
    const handshakes = asked(h)
    const fourth = await clientProcess(h, [{kind: 'connection'}, submit('r-9')])
    expect(fourth.results[0]).toMatchObject({ok: true, value: {paired: false, remembered: false, allowSend: false}})
    expect(fourth.results[1]).toMatchObject({ok: false, error: 'PAIR_REQUIRED'})
    expect(asked(h)).toBe(handshakes)
    expect(submitsReceived(h, 'r-9')).toBe(0)
  })
})

describe('B04 remembered link · conflicts between instances', () => {
  it('a second DSH instance cannot take over the remembered pipe; the first keeps serving', async () => {
    const h = s.home()
    await enrol(h)
    const {host: first} = await s.host(h)
    const second = await s.host(h)
    expect(second.bound).toBe(false)
    expect(second.failure).toBe('E_LINK_IN_USE')
    await second.host.exited
    const client = new RememberedClient(h.dir)
    expect(await client.handle(submit('r-1'))).toMatchObject({id: 'r-1'})
    expect(ledger(h).filter((e) => e.t === 'send').map((e) => e.pid)).toEqual([first.child.pid])
    client.close()
  })
})
