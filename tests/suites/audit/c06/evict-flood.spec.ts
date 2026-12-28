// C06 · N01「满额踢掉未握手连接」× 记住本机自动重连：被踢的会不会是正在握手的合法客户端。
// 攻击方只做一件事：每收到一帧（commit 或 busy 告别）就再开一条新连接，始终保持 8 条在途。
// 每条新连接都会踢掉最老的 handshake 连接；合法客户端在收到 commit 到发出 hello 之间也是 handshake。
// 真实命名管道（一次性名字），不碰 DSH。期望：不持钥的连接不能让持钥客户端失败。红 = 缺陷仍在。
import { randomBytes } from 'node:crypto'
import { createConnection, type Socket } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import { connectLocal, listenLocal, resolveLocalLinkPath, type LocalLinkError } from '../../../../src/local-link.ts'

const cleanups: Array<() => unknown> = []
afterEach(async () => { while (cleanups.length > 0) await cleanups.pop()?.() })
const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))
const linkName = () => `hb-c06-flood-${process.pid}-${randomBytes(4).toString('hex')}`

async function legitimateTry(name: string, key: Buffer): Promise<{ ok: true } | { ok: false; code: string; reason?: string }> {
  try {
    const conn = await connectLocal({ name, deviceKey: key, onCode: () => undefined, timeoutMs: 3000 })
    const reply = await conn.request({ kind: 'health' }, 2000)
    conn.close()
    return reply === 'pong' ? { ok: true } : { ok: false, code: 'BAD_REPLY' }
  } catch (e) {
    const err = e as LocalLinkError
    return { ok: false, code: err.code, reason: err.reason }
  }
}

describe('C06-L2 N01 踢人规则 × 持续新连接', () => {
  it('攻击方持续开新连接（不发任何握手），持钥客户端的连接尝试全部成功', { timeout: 20_000 }, async () => {
    const name = linkName()
    const key = randomBytes(32)
    const server = await listenLocal({ name, deviceKey: key, onPair: async () => true, handle: async () => 'pong' })
    cleanups.push(() => server.close())
    expect(await legitimateTry(name, key)).toEqual({ ok: true })

    let stop = false
    const live = new Set<Socket>()
    const open = (): void => {
      if (stop) return
      const socket = createConnection(resolveLocalLinkPath(name))
      live.add(socket)
      socket.on('error', () => undefined)
      let replaced = false
      const again = () => { if (!replaced) { replaced = true; setImmediate(open) } }
      socket.once('data', again) // commit 或 busy：立刻再来一条
      socket.once('close', () => { live.delete(socket); again() })
    }
    for (let i = 0; i < 8; i++) open()
    cleanups.push(() => { stop = true; for (const s of live) s.destroy() })
    await sleep(100)

    const tries: Array<Awaited<ReturnType<typeof legitimateTry>>> = []
    for (const end = Date.now() + 4_000; Date.now() < end;) {
      tries.push(await legitimateTry(name, key))
      await sleep(50)
    }
    const ok = tries.filter(t => t.ok).length
    expect(ok, `成功 ${ok}/${tries.length}；失败：${JSON.stringify([...new Set(tries.filter(t => !t.ok).map(t => JSON.stringify(t)))])}`).toBe(tries.length)
  })
})
