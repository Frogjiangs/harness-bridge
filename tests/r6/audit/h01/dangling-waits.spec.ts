// R6 / H01: a request's handler keeps running after its connection is gone.
// Real named pipes (throwaway names), the real Runner, JobStore and job API, as tests/r6/link/lanes.spec.ts.
// No DSH profile, model call or network. Expected to FAIL until a closed connection releases its
// parked waits (desired behaviour is asserted; the failure message carries the actual one).
import { randomBytes } from 'node:crypto'
import { afterEach, describe, expect, it } from 'vitest'
import { connectLocal, listenLocal, type LocalConnection, type LocalLinkError } from '../../../../src/local-link.ts'
import { jobs } from '../../../../src/job-api.ts'
import { Runner } from '../../../../src/runner.ts'
import { JobStore } from '../../../../src/store.ts'

const cleanups: Array<() => unknown> = []
afterEach(async () => { while (cleanups.length > 0) await cleanups.pop()?.() })
const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))
async function until(check: () => boolean, ms = 5000) {
  for (const end = Date.now() + ms; !check();) {
    if (Date.now() > end) throw Error('condition not met in time')
    await sleep(5)
  }
}
const forbidden = async (): Promise<never> => { throw Error('NO_MODEL_CALLS') }

describe('H01-2 waits of a closed connection stay parked on the host', () => {
  it('eight reconnects of one client fill the job\'s 64 wait subscriptions; its next wait is refused', { timeout: 20_000 }, async () => {
    const db = new JobStore(':memory:')
    const scope = 'r6-h01-waits'
    const runner = new Runner(db, scope, { acquire: forbidden, run: forbidden }, { simulation: false, maxActive: 1 })
    const queued = db.create(scope, 'held', 'local-only').job.id
    const parked = { now: 0, entered: 0 }
    const name = `hb-h01-waits-${process.pid}-${randomBytes(4).toString('hex')}`
    const key = randomBytes(32)
    // As remembered-host: the key holder is accepted without a prompt.
    const listener = await listenLocal({
      name, deviceKey: key, onPair: async () => true,
      async handle(_peer, body, signal) {
        parked.entered++
        parked.now++
        try { return await jobs(runner, body, { desktop: true, live: true, canWrite: true, route: forbidden, signal }) }
        finally { parked.now-- }
      },
    })
    cleanups.push(async () => { await listener.close(); await runner.stop(); db.close() })
    const connect = async (): Promise<LocalConnection> => {
      const conn = await connectLocal({ name, deviceKey: key, onCode: () => undefined, timeoutMs: 5000 })
      cleanups.push(() => conn.close())
      return conn
    }
    const wait = (conn: LocalConnection) => conn.request({ kind: 'wait', id: queued, until: 'terminal', timeoutMs: 15_000 }, 20_000)

    // A client whose pipe keeps dropping: each new link re-issues its eight waits (the wait lane's cap).
    for (let cycle = 1; cycle <= 8; cycle++) {
      const conn = await connect()
      for (let i = 0; i < 8; i++) void wait(conn).catch(() => undefined)
      await until(() => parked.entered === cycle * 8)
      conn.close()
      await conn.closed
    }
    await sleep(200)
    const stale = parked.now

    const fresh = await connect()
    // An accepted wait parks (the job never ends); a refused one answers at once.
    const outcome = await Promise.race([
      wait(fresh).then(
        () => 'answered',
        (e: LocalLinkError) => ({ code: e.code, message: e.message }),
      ),
      sleep(1000).then(() => 'parked'),
    ])
    // Desired: no handler of a closed connection is still parked, and a fresh wait is accepted.
    expect({ staleAfterClose: stale, freshWait: outcome })
      .toEqual({ staleAfterClose: 0, freshWait: 'parked' })
  })
})
