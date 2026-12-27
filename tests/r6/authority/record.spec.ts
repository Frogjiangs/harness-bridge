/**
 * B04 · the grant record (remembered-device.ts) and the host binding (remembered-host.ts), in
 * process, each case under its own temporary DSH_HOME. Every refusal is paired with the valid
 * positive it was derived from.
 */
import {randomBytes} from 'node:crypto'
import {mkdirSync, readFileSync} from 'node:fs'
import type {Context} from '@deepseek-ai/cordis'
import {describe, expect, it, vi} from 'vitest'
import {deviceDirectory, devicePipe, enrollDevice, forgetDevice, loadDevice, stillEnrolled} from '../../../src/remembered-device.ts'
import {DeviceBinding, rememberedBinding} from '../../../src/remembered-host.ts'
import {recordBytes, recordPath, suite, useHome, writeRecord, type Home} from './kit.ts'

const s = suite()
const LOCAL = {allowsRemoteAuthorities: false}
const ctxOf = (services: Record<string, unknown>) => ({get: (name: string) => services[name]}) as unknown as Context
const localBinding = (h: Home) => rememberedBinding(ctxOf({connection: LOCAL}), h.dir)
type Raw = {format: unknown; id: string; sessionId: unknown; write: unknown; key: string}

function enrolled(h: Home, sessionId = 'sess-A', write = true): Raw {
  enrollDevice(h.dir, sessionId, write)
  return JSON.parse(readFileSync(recordPath(h), 'utf8')) as Raw
}

const B64URL = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'
/** Same 32 bytes, different text: the 43rd character's unused low bits set. */
const nonCanonical = (key: string) => key.slice(0, 42) + B64URL[B64URL.indexOf(key[42] as string) | 1]

describe('B04 grant record · written only by the maintenance path, read strictly', () => {
  it('the default directory follows DSH_HOME (temporary here)', () => {
    const h = s.home()
    expect(useHome(h)).toBe(h.dir)
    expect(deviceDirectory()).toBe(h.dir)
  })

  it('enrolment writes one scoped record, never overwrites, and refuses an invalid scope', () => {
    const h = s.home()
    for (const [sid, write] of [['', true], ['a/b', true], ['a'.repeat(101), true], [' sess', true], ['sess-A', 'yes']] as const) {
      expect(() => enrollDevice(h.dir, sid, write as boolean)).toThrow('INVALID_DEVICE_SCOPE')
      expect(recordBytes(h)).toBeUndefined()
    }
    const raw = enrolled(h)
    expect(raw).toMatchObject({format: 1, sessionId: 'sess-A', write: true})
    expect(Object.keys(raw).sort()).toEqual(['format', 'id', 'key', 'sessionId', 'write'])
    const device = loadDevice(h.dir)
    expect(device).toMatchObject({id: raw.id, sessionId: 'sess-A', write: true})
    expect(devicePipe(device!)).toBe('hb-device-' + raw.id)
    expect(Object.isFrozen(device)).toBe(true)
    const before = recordBytes(h) as Buffer
    expect(() => enrollDevice(h.dir, 'sess-B', false)).toThrow(/EEXIST/)
    expect(recordBytes(h)?.equals(before)).toBe(true)
  })

  it('every damaged or altered record loads as nothing; the valid one loads', () => {
    const h = s.home()
    const valid = enrolled(h)
    const mutations: Array<[string, unknown]> = [
      ['format 2', {...valid, format: 2}],
      ['format "1"', {...valid, format: '1'}],
      ['format missing', {...valid, format: undefined}],
      ['id one short', {...valid, id: valid.id.slice(1)}],
      ['id upper-case hex', {...valid, id: 'A'.repeat(32)}],
      ['id not hex', {...valid, id: 'g'.repeat(32)}],
      ['id a number', {...valid, id: 7}],
      ['session with a slash', {...valid, sessionId: 'a/b'}],
      ['session empty', {...valid, sessionId: ''}],
      ['session 101 chars', {...valid, sessionId: 'a'.repeat(101)}],
      ['session a number', {...valid, sessionId: 42}],
      ['write as text', {...valid, write: 'true'}],
      ['write as number', {...valid, write: 1}],
      ['write missing', {...valid, write: undefined}],
      ['key one short', {...valid, key: valid.key.slice(1)}],
      ['key one long', {...valid, key: valid.key + 'A'}],
      ['key non-canonical tail', {...valid, key: nonCanonical(valid.key)}],
      ['key in standard base64', {...valid, key: '+' + valid.key.slice(1)}],
      ['key missing', {...valid, key: undefined}],
      ['key a number', {...valid, key: 1}],
      ['not JSON', '{'],
      ['empty file', ''],
      ['JSON array', '[]'],
      ['JSON null', 'null'],
      ['UTF-8 BOM', '\uFEFF' + JSON.stringify(valid)],
      ['truncated', JSON.stringify(valid).slice(0, -3)],
    ]
    const original = recordBytes(h) as Buffer
    for (const [name, value] of mutations) {
      writeRecord(h, value)
      expect(loadDevice(h.dir), name).toBeUndefined()
      writeRecord(h, original)
      expect(loadDevice(h.dir), name + ' (restored)').toMatchObject({id: valid.id})
    }
    // A directory where the record should be.
    const other = s.home()
    mkdirSync(recordPath(other), {recursive: true})
    expect(loadDevice(other.dir)).toBeUndefined()
  })

  it('only the exact grant stays enrolled, and forgetting an old grant never removes a newer decision', () => {
    const h = s.home()
    const raw = enrolled(h)
    const g1 = loadDevice(h.dir)!
    expect(stillEnrolled(h.dir, g1)).toBe(true)
    const original = recordBytes(h) as Buffer
    for (const change of [{write: false}, {sessionId: 'sess-B'}, {id: '0'.repeat(32)}, {key: randomBytes(32).toString('base64url')}]) {
      writeRecord(h, {...raw, ...change})
      expect(stillEnrolled(h.dir, g1)).toBe(false)
      forgetDevice(h.dir, g1) // the old grant may not delete what replaced it
      expect(recordBytes(h)).toBeDefined()
    }
    writeRecord(h, original)
    expect(stillEnrolled(h.dir, g1)).toBe(true)
    forgetDevice(h.dir, g1)
    expect(recordBytes(h)).toBeUndefined()
    expect(stillEnrolled(h.dir, g1)).toBe(false)

    enrollDevice(h.dir, 'sess-A', true) // the same scope again: a new id and key
    const g2 = loadDevice(h.dir)!
    expect(g2.id).not.toBe(g1.id)
    expect(stillEnrolled(h.dir, g1)).toBe(false)
    forgetDevice(h.dir, g1)
    expect(loadDevice(h.dir)).toEqual(g2)
    forgetDevice(h.dir, g2)
    expect(recordBytes(h)).toBeUndefined()
  })
})

describe('B04 host binding · no file is authority outside a local deployment', () => {
  it('binds only with an explicit local connection and, if present, a loopback web server', () => {
    const h = s.home()
    enrolled(h)
    const positives = [
      {connection: LOCAL},
      {connection: LOCAL, webServer: {host: '127.0.0.1'}},
      {connection: LOCAL, webServer: {host: '127.9.8.7'}},
      {connection: LOCAL, webServer: {host: '::1'}},
    ]
    for (const services of positives) {
      const binding = rememberedBinding(ctxOf(services), h.dir)
      expect(binding, JSON.stringify(services)).toBeInstanceOf(DeviceBinding)
      expect(binding?.sessionId).toBe('sess-A')
    }
    const refusals = [
      {},
      {connection: {}},
      {connection: {allowsRemoteAuthorities: true}},
      {connection: {allowsRemoteAuthorities: 'false'}},
      {connection: {allowsRemoteAuthorities: 0}},
      {connection: {allowsRemoteAuthorities: null}},
      ...['', '0.0.0.0', '::', 'localhost', '192.168.1.20', '10.0.0.5', '::ffff:127.0.0.1', '127.0.0.1.nip.io', 'example.com'].map((host) => ({
        connection: LOCAL,
        webServer: {host},
      })),
      {connection: LOCAL, webServer: {}},
    ]
    for (const services of refusals) expect(rememberedBinding(ctxOf(services), h.dir), JSON.stringify(services)).toBeUndefined()
    // Nothing to bind without a record, even locally.
    forgetDevice(h.dir, loadDevice(h.dir)!)
    expect(localBinding(h)).toBeUndefined()
  })

  it('admits only peers it accepted, and only while its exact record stands', () => {
    const h = s.home()
    enrolled(h)
    const binding = localBinding(h)!
    expect(binding.accept('peer-1')).toBe(true)
    expect(binding.authorize('peer-1')).toBe(true)
    expect(() => binding.authorize('peer-2')).toThrow('E_LINK_REVOKED') // never accepted

    const original = recordBytes(h) as Buffer
    writeRecord(h, '{damaged')
    expect(binding.current()).toBe(false)
    expect(binding.accept('peer-3')).toBe(false)
    expect(() => binding.authorize('peer-1')).toThrow('E_LINK_REVOKED')
    writeRecord(h, original) // the very same record: the very same grant
    expect(binding.authorize('peer-1')).toBe(true)

    binding.revoke()
    expect(recordBytes(h)).toBeUndefined()
    expect(binding.accept('peer-4')).toBe(false)
    expect(() => binding.authorize('peer-1')).toThrow('E_LINK_REVOKED')
    // A withdrawn binding stays withdrawn, even if the identical record comes back.
    writeRecord(h, original)
    expect(binding.current()).toBe(false)
    expect(binding.accept('peer-5')).toBe(false)
    // Positive: a fresh binding over that record admits again.
    const fresh = localBinding(h)!
    expect(fresh.accept('peer-6')).toBe(true)
    expect(fresh.authorize('peer-6')).toBe(true)
  })

  it('a read-only grant authorizes reads only; a stale binding revoking cannot delete a newer decision', () => {
    const h = s.home()
    enrolled(h, 'sess-A', false)
    const readOnly = localBinding(h)!
    expect(readOnly.accept('peer-1')).toBe(true)
    expect(readOnly.authorize('peer-1')).toBe(false)
    expect(readOnly.write).toBe(false)

    forgetDevice(h.dir, loadDevice(h.dir)!)
    enrollDevice(h.dir, 'sess-A', true) // the owner re-decides while the old binding is still around
    const newer = loadDevice(h.dir)!
    readOnly.revoke()
    expect(loadDevice(h.dir)).toEqual(newer)
    expect(readOnly.accept('peer-2')).toBe(false)
    const current = localBinding(h)!
    expect(current.accept('peer-3')).toBe(true)
    expect(current.authorize('peer-3')).toBe(true)
  })
})

describe('B04 host binding · activate opens only the bound session for a current write grant', () => {
  function controller(options: {agents?: Map<string, unknown>; resolve?: (sid: string) => Promise<unknown>; none?: boolean} = {}) {
    const resolveAgent = vi.fn(options.resolve ?? (async (sid: string) => ({agent: {session: {id: sid}}})))
    const services: Record<string, unknown> = {connection: LOCAL}
    if (!options.none) services.sessionController = {resolveAgent}
    const ctx = {get: (name: string) => services[name], agents: options.agents ?? new Map()} as unknown as Context
    return {ctx, resolveAgent}
  }
  function gate() {
    let open: (() => void) | undefined
    const resolve = (sid: string) =>
      new Promise((done) => {
        open = () => done({agent: {session: {id: sid}}})
      })
    return {resolve, open: () => open?.()}
  }

  it('resolves exactly the bound session once, and nothing when it is already open', async () => {
    const h = s.home()
    enrolled(h)
    const binding = localBinding(h)!
    const first = controller()
    await expect(binding.activate(first.ctx)).resolves.toBeUndefined()
    expect(first.resolveAgent).toHaveBeenCalledTimes(1)
    expect(first.resolveAgent).toHaveBeenCalledWith('sess-A')

    const open = controller({agents: new Map([['sess-A', {}]])})
    await binding.activate(open.ctx)
    expect(open.resolveAgent).not.toHaveBeenCalled()

    const g = gate()
    const slow = controller({resolve: g.resolve})
    const both = Promise.all([binding.activate(slow.ctx), binding.activate(slow.ctx)])
    g.open()
    await both
    expect(slow.resolveAgent).toHaveBeenCalledTimes(1)
  })

  it('a controller resolving another session, or no controller, is not success', async () => {
    const h = s.home()
    enrolled(h)
    const binding = localBinding(h)!
    await expect(binding.activate(controller({resolve: async () => ({agent: {session: {id: 'sess-B'}}})}).ctx)).rejects.toThrow('SESSION_NOT_READY')
    await expect(binding.activate(controller({resolve: async () => ({})}).ctx)).rejects.toThrow('SESSION_NOT_READY')
    await expect(binding.activate(controller({none: true}).ctx)).rejects.toThrow('SESSION_NOT_READY')
    await expect(binding.activate(controller().ctx)).resolves.toBeUndefined()
  })

  it('refuses a read-only, withdrawn or mid-way forgotten grant without opening anything', async () => {
    const h = s.home()
    enrolled(h, 'sess-A', false)
    const readOnly = controller()
    await expect(localBinding(h)!.activate(readOnly.ctx)).rejects.toThrow('E_LINK_REVOKED')
    expect(readOnly.resolveAgent).not.toHaveBeenCalled()
    forgetDevice(h.dir, loadDevice(h.dir)!)

    enrolled(h, 'sess-A', true)
    const g = gate()
    const midway = controller({resolve: g.resolve})
    const pending = localBinding(h)!.activate(midway.ctx)
    forgetDevice(h.dir, loadDevice(h.dir)!) // the owner forgets while the session is being opened
    g.open()
    await expect(pending).rejects.toThrow('E_LINK_REVOKED')

    enrolled(h, 'sess-A', true)
    const withdrawn = localBinding(h)!
    withdrawn.revoke()
    const late = controller()
    await expect(withdrawn.activate(late.ctx)).rejects.toThrow('E_LINK_REVOKED')
    expect(late.resolveAgent).not.toHaveBeenCalled()

    enrolled(h, 'sess-A', true)
    await expect(localBinding(h)!.activate(controller().ctx)).resolves.toBeUndefined()
  })
})
