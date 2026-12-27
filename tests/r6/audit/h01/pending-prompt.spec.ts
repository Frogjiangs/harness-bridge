// R6 / H01: any local process that finishes the plain handshake takes the session's one pairing
// prompt; T3's own pairing is then refused at once and reported as the owner's refusal.
// Real DSH rc.2 fixture as tests/r6/link/desktop-host.spec.ts; simulation only, no profile,
// network or model. Expected to FAIL while a held prompt turns T3 away as `rejected`.
import { randomUUID } from 'node:crypto'
import { afterEach, describe, expect, it } from 'vitest'
import { parseView, request, type BridgeView, type PanelAction } from '../../../../src/client/remote.ts'
import { DesktopClient } from '../../../../src/desktop-client.ts'
import { installDesktop } from '../../../../src/desktop.ts'
import { connectLocal } from '../../../../src/local-link.ts'
import { JobStore } from '../../../../src/store.ts'
import { createDesktopFixture, type DesktopFixture } from '../../../desktop-fixture.ts'

type State = { paired: boolean; pending: boolean; code?: string; ended?: { reason: string } }
let fixture: DesktopFixture | undefined
let db: JobStore | undefined
const cleanups: Array<() => unknown> = []
afterEach(async () => {
  try { while (cleanups.length > 0) await cleanups.pop()?.() } finally {
    await fixture?.close()
    fixture = undefined
    db?.close()
    db = undefined
  }
})
const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))
async function until(check: () => boolean | Promise<boolean>, ms = 5000) {
  for (const end = Date.now() + ms; !(await check());) {
    if (Date.now() > end) throw Error('condition not met in time')
    await sleep(10)
  }
}

describe('H01-5 the one pairing prompt can be taken by another local process', () => {
  it('T3 is turned away as "rejected" although the owner answered nothing', async () => {
    const store = db = new JobStore(':memory:')
    fixture = await createDesktopFixture(async (host, studio) => {
      await host.plugin({
        inject: ['llm', 'agents', 'typert', 'typertGateway', 'connection', 'sessions'],
        apply(ctx) { installDesktop(ctx, studio, store) },
      })
    })
    const f = fixture
    const panel = async (action: PanelAction = { kind: 'read' }) =>
      parseView(await request(f.client, f.sessionId, action), f.sessionId) as BridgeView
    const alias = (await panel({ kind: 'enable', alias: 'h01-' + randomUUID().slice(0, 8) })).alias

    // Another process of this user: the alias is on the panel and in the pipe list; no key needed.
    let squatterCode: string | undefined
    const squatter = connectLocal({ name: alias, onCode: c => { squatterCode = c }, timeoutMs: 15_000 })
    squatter.then(c => c.close(), () => undefined)
    await until(async () => (await panel()).pending !== undefined)

    const c = new DesktopClient('simulation')
    cleanups.push(() => c.close())
    const offer = await c.handle({ kind: 'pair', alias }) as State
    await until(async () => !(await c.handle({ kind: 'connection' }) as State).pending)
    const after = await c.handle({ kind: 'connection' }) as State
    const view = await panel()
    const facts = {
      t3FirstReply: { pending: offer.pending, hasCode: typeof offer.code === 'string' },
      t3Ended: after.ended?.reason,
      panelPromptIsSquatter: view.pending?.code === squatterCode && view.pending?.code !== offer.code,
    }
    console.log(JSON.stringify(facts))
    // Desired: T3 is told another pairing is waiting for the owner (`busy`), not that the owner refused.
    expect(facts.t3Ended).toBe('busy')
  })
})
