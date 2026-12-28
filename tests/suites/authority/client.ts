/**
 * B04 test client: a real Node 24 child process (run with --experimental-transform-types) standing
 * in for a freshly started T3 connector. It uses the public default constructor, so the grant
 * directory comes from DSH_HOME, runs the commands it was given once each, and prints the outcomes.
 * It keeps no memory between runs, which is exactly what a restarted connector has.
 */
import {tmpdir} from 'node:os'
import {resolve, sep} from 'node:path'
import type {Command} from '../../../src/protocol.ts'
import {RememberedClient} from '../../../src/remembered-client.ts'
import {deviceDirectory} from '../../../src/remembered-device.ts'

const temp = resolve(tmpdir())
const inside = (path: string | undefined) => !!path && resolve(path).startsWith(temp + sep) && resolve(path).includes('hb-b04-')
if (!inside(process.env.DSH_HOME) || !inside(deviceDirectory())) process.exit(3)

const commands = JSON.parse(process.env.HB_COMMANDS || '[]') as Command[]
const client = new RememberedClient()
const results: Array<Record<string, unknown>> = []
for (const command of commands) {
  try {
    results.push({ok: true, value: await client.handle(command)})
  } catch (error) {
    const e = error as {message?: unknown; code?: unknown; reason?: unknown}
    results.push({ok: false, error: String(e.message), code: e.code, reason: e.reason})
  }
}
client.close()
process.stdout.write(JSON.stringify({defaultDir: client.dir === deviceDirectory(), results}))
