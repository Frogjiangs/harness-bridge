// R6 / H01: the reason T3 reports when DSH turns the bridge off or unloads it.
// desktop-client.ts documents `host-closed` for "the DSH listener went away in order (bridge
// disabled, app closing)" and `revoked` for "the DSH owner disconnected it". Real DSH rc.2 fixture
// as tests/r6/link/desktop-host.spec.ts; simulation routes only, no profile, network or model.
// Expected to FAIL while desktop.ts closes every binding through drop(b) (reason `revoked`).
import { randomUUID } from 'node:crypto'
import { afterEach, describe, expect, it } from 'vitest'
import { parseView, request, type BridgeView, type PanelAction } from '../../../../src/client/remote.ts'
import { DesktopClient } from '../../../../src/desktop-client.ts'
import { installDesktop } from '../../../../src/desktop.ts'
import { JobStore } from '../../../../src/store.ts'
import { createDesktopFixture, type DesktopFixture } from '../../../desktop-fixture.ts'

type State = { paired: boolean; pending: boolean; ended?: { reason: string } }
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

async function setup() {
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
  const enable = async () => (await panel({ kind: 'enable', alias: 'h01-' + randomUUID().slice(0, 8) })).alias
  async function pair(c: DesktopClient, alias: string) {
    const offer = await c.handle({ kind: 'pair', alias }) as { code?: string }
    let id = ''
    await until(async () => {
      const pending = (await panel()).pending
      id = pending?.id ?? ''
      return pending !== undefined && pending.code === offer.code
    })
    await panel({ kind: 'pair', id, accept: true, allowSend: false })
    await until(async () => (await c.handle({ kind: 'connection' }) as State).paired)
  }
  return { f, panel, enable, pair }
}
function client() {
  const c = new DesktopClient('simulation')
  cleanups.push(() => c.close())
  return c
}
const state = async (c: DesktopClient) => await c.handle({ kind: 'connection' }) as State

describe('H01-3 T3 is told "revoked" when DSH only closed the bridge', () => {
  it('owner turns the bridge off', async () => {
    const { panel, enable, pair } = await setup()
    const c = client()
    await pair(c, await enable())
    await panel({ kind: 'disable' })
    await until(async () => !(await state(c)).paired)
    expect((await state(c)).ended?.reason).toBe('host-closed')
  })

  it('DSH unloads the plugin (app closing)', async () => {
    const { f, enable, pair } = await setup()
    const c = client()
    await pair(c, await enable())
    fixture = undefined
    await f.close()
    await until(async () => !(await state(c)).paired)
    expect((await state(c)).ended?.reason).toBe('host-closed')
  })
})
