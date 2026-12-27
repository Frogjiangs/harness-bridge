/**
 * 0.2.20 · s07 attack suite — T3-side remembered client error exits.
 * A remembered record with no listening host: every reply, error message, code, JSON form
 * and inspected (log) form must stay free of device.id, key and the pipe name.
 */
import {mkdtempSync, rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {inspect} from 'node:util'
import {afterEach, describe, expect, it} from 'vitest'
import {RememberedClient} from '../../../../src/remembered-client.ts'
import {saveDevice} from '../../../../src/remembered-device.ts'

const roots: string[] = []
afterEach(() => { for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true, maxRetries: 3 }) })

describe('s07 · 记住这台电脑 · T3 端出口', () => {
  it('S07-C1 宿主不在线时 connection/health/submit 的返回与错误（含日志形态）不含 id/key/管道名', async () => {
    const root = mkdtempSync(join(tmpdir(), 'hb-s07-client-'))
    roots.push(root)
    const dir = join(root, 'dsh', 'state', 'harness-bridge')
    const d = saveDevice(dir, 'sess-A', true, { replace: true })
    const client = new RememberedClient(dir)
    const exits: string[] = []
    for (const cmd of [
      { kind: 'connection' },
      { kind: 'health' },
      { kind: 'submit', requestId: 's07-c1', text: 'hello' },
      { kind: 'status', id: 'job-x' },
    ]) {
      try {
        exits.push(JSON.stringify(await client.handle(cmd as never)))
      } catch (e) {
        const err = e as Error & { code?: unknown; cause?: unknown }
        exits.push(String(err.message), String(err.code ?? ''), JSON.stringify(err), inspect(err, { depth: 5 }))
      }
    }
    client.close()
    const text = exits.join('\n')
    for (const s of [d.id, d.key.toString('base64url'), d.key.toString('hex'), 'hb-device-']) expect(text).not.toContain(s)
  }, 30000)
})
