// C06-C2: RememberedClient drops only the stale/unverified link (without permanently setting
// `detached`) when permissions change, grants re-enroll, or the peer temporarily fails identity
// verification. Only explicit disconnect / close() detaches the connector.
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { listenLocal } from '../../../src/local-link.ts'
import { RememberedClient } from '../../../src/remembered-client.ts'
import { clearDevice, devicePipe, enrollDevice, loadDevice, type Device } from '../../../src/remembered-device.ts'

const cleanups: Array<() => unknown> = []
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.()
})

describe('RememberedClient dropLink vs detached', () => {
  it('auto-recovers when permission switches write -> read-only -> write, while revocation with no new grant still requires pairing', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hb-rem-perm-'))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }))

    const submitted: string[] = []
    const serve = async (grant: Device) => {
      const server = await listenLocal({
        name: devicePipe(grant),
        deviceKey: grant.key,
        onPair: async () => true,
        handle: async (_peer, body) => {
          const cmd = body as { kind: string; text?: string }
          if (cmd.kind === 'health') {
            return { simulation: false, ready: true, target: 'desktop', write: grant.write, subscriptionOnly: true, mode: 'subscription' }
          }
          if (cmd.kind === 'submit') {
            if (!grant.write) throw Error('READ_ONLY')
            submitted.push(cmd.text ?? '')
            return { id: 'job-' + submitted.length, state: 'queued' }
          }
          return []
        },
      })
      cleanups.push(() => server.close())
      return server
    }

    // 1. Initial write grant
    enrollDevice(dir, 'sess-1', true)
    const writeGrant1 = loadDevice(dir)!
    const server1 = await serve(writeGrant1)
    const client = new RememberedClient(dir)
    cleanups.push(() => client.close())
    expect(await client.handle({ kind: 'health' })).toMatchObject({ paired: true, remembered: true, allowSend: true, write: true })
    expect(await client.handle({ kind: 'submit', requestId: 'r1', text: 'first-write' })).toMatchObject({ id: 'job-1' })

    // 2. Owner changes permission from write -> read-only (old link still open when first called)
    clearDevice(dir)
    enrollDevice(dir, 'sess-1', false)
    const readOnlyGrant = loadDevice(dir)!
    const server2 = await serve(readOnlyGrant)
    await expect(client.handle({ kind: 'list' })).rejects.toThrow('E_LINK_REVOKED')
    await server1.close()

    // Next call automatically reconnects under the read-only grant (never locked as DEVICE_DETACHED)
    expect(await client.handle({ kind: 'health' })).toMatchObject({ paired: true, remembered: true, allowSend: false, write: false })
    await expect(client.handle({ kind: 'submit', requestId: 'r-ro', text: 'blocked-when-ro' })).rejects.toThrow('READ_ONLY')

    // 3. Owner changes permission back from read-only -> write
    clearDevice(dir)
    enrollDevice(dir, 'sess-1', true)
    const writeGrant2 = loadDevice(dir)!
    const server3 = await serve(writeGrant2)
    await expect(client.handle({ kind: 'health' })).rejects.toThrow('E_LINK_REVOKED')
    await server2.close()

    // Next call automatically restores write capability
    expect(await client.handle({ kind: 'health' })).toMatchObject({ paired: true, remembered: true, allowSend: true, write: true })
    expect(await client.handle({ kind: 'submit', requestId: 'r2', text: 'restored-write' })).toMatchObject({ id: 'job-2' })
    expect(submitted).toEqual(['first-write', 'restored-write'])

    // 4. Revoked with NO new grant on disk: explicitly requires pairing (not DEVICE_DETACHED)
    clearDevice(dir)
    const noGrantErr = await client.handle({ kind: 'submit', requestId: 'r3', text: 'must-not-send' })
      .then(() => undefined, (e: Error & { code?: string }) => e)
    expect(noGrantErr?.message).toBe('PAIR_REQUIRED')
    expect(noGrantErr?.code).toBeUndefined()
    expect(await client.handle({ kind: 'health' })).toMatchObject({ paired: false, remembered: false, ready: false })
    expect(submitted).toEqual(['first-write', 'restored-write'])

    // 5. Explicit disconnect still sets DEVICE_DETACHED even when a valid grant exists
    enrollDevice(dir, 'sess-1', true)
    await server3.close()
    await serve(loadDevice(dir)!)
    expect(await client.handle({ kind: 'disconnect' })).toMatchObject({ paired: false, remembered: true })
    const detachedErr = await client.handle({ kind: 'list' })
      .then(() => undefined, (e: Error & { code?: string }) => e)
    expect(detachedErr?.message).toBe('PAIR_REQUIRED')
    expect(detachedErr?.code).toBe('DEVICE_DETACHED')
  })

  it('never sends task text on repeated calls against a wrong peer identity, and recovers once the peer is valid', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hb-rem-peer-'))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }))

    enrollDevice(dir, 'sess-peer', true)
    const grant = loadDevice(dir)!
    const receivedNonHealth: Array<{ kind: string; text?: string }> = []
    let healthReply: Record<string, unknown> = { simulation: true, ready: true, target: 'desktop', write: true, mode: 'subscription' }

    const server = await listenLocal({
      name: devicePipe(grant),
      deviceKey: grant.key,
      onPair: async () => true,
      handle: async (_peer, body) => {
        const cmd = body as { kind: string; text?: string }
        if (cmd.kind === 'health') return healthReply
        receivedNonHealth.push(cmd)
        return { id: 'ok-job', state: 'queued' }
      },
    })
    cleanups.push(() => server.close())

    const client = new RememberedClient(dir)
    cleanups.push(() => client.close())

    // Repeated calls against wrong peer identities (simulation, read-only mismatch, wrong target)
    const badIdentities: Array<Record<string, unknown>> = [
      { simulation: true, ready: true, target: 'desktop', write: true, mode: 'subscription' },
      { simulation: false, ready: true, target: 'desktop', write: false, mode: 'subscription' },
      { simulation: false, ready: true, target: 'acp', write: true, mode: 'subscription' },
    ]
    for (let i = 0; i < badIdentities.length; i++) {
      healthReply = badIdentities[i]!
      await expect(client.handle({ kind: 'submit', requestId: `bad-${i}`, text: `secret-prompt-${i}` }))
        .rejects.toThrow('UNEXPECTED_PEER')
    }
    expect(receivedNonHealth).toEqual([])

    // Peer becomes valid: client recovers without DEVICE_DETACHED and now delivers the prompt
    healthReply = { simulation: false, ready: true, target: 'desktop', write: true, subscriptionOnly: true, mode: 'subscription' }
    expect(await client.handle({ kind: 'submit', requestId: 'good-1', text: 'verified-prompt' }))
      .toMatchObject({ id: 'ok-job', state: 'queued' })
    expect(receivedNonHealth).toEqual([{ kind: 'submit', requestId: 'good-1', text: 'verified-prompt' }])

    // An already-open link whose later health probe turns bad drops only the link, not detached
    healthReply = { simulation: true, ready: true, target: 'desktop', write: true, mode: 'subscription' }
    await expect(client.handle({ kind: 'health' })).rejects.toThrow('UNEXPECTED_PEER')
    await expect(client.handle({ kind: 'submit', requestId: 'bad-after', text: 'secret-after-drift' }))
      .rejects.toThrow('UNEXPECTED_PEER')
    expect(receivedNonHealth).toHaveLength(1)

    // Recovers again once identity is valid
    healthReply = { simulation: false, ready: true, target: 'desktop', write: true, subscriptionOnly: true, mode: 'subscription' }
    expect(await client.handle({ kind: 'health' })).toMatchObject({ paired: true, remembered: true, allowSend: true })
  })
})
