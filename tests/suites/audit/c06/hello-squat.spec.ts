// C06 · N01 × 记住本机：满额时只踢 handshake 状态的连接。
// 任何本机进程只要发一帧明文 hello（随便一把 X25519 公钥，不需要设备密钥）就进入 confirming，
// 不再是被踢对象，占满 4 个名额 10 秒；合法的记住本机客户端被回 busy。
// 真实命名管道（一次性名字），不碰 DSH。期望行为写成断言：红 = 缺陷仍在。
import { generateKeyPairSync, randomBytes } from 'node:crypto'
import { createConnection, type Socket } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import { connectLocal, listenLocal, resolveLocalLinkPath, type LocalLinkError } from '../../../../src/local-link.ts'

const cleanups: Array<() => unknown> = []
afterEach(async () => { while (cleanups.length > 0) await cleanups.pop()?.() })
const linkName = () => `hb-c06-squat-${process.pid}-${randomBytes(4).toString('hex')}`

const frame = (message: object): Buffer => {
  const body = Buffer.from(JSON.stringify(message), 'utf8')
  const head = Buffer.allocUnsafe(4)
  head.writeUInt32BE(body.length, 0)
  return Buffer.concat([head, body])
}

/** Reads the clear-text commit, answers with a well-formed hello (no device key), waits for reveal. */
function helloSquatter(name: string): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = createConnection(resolveLocalLinkPath(name))
    socket.on('error', () => undefined)
    let seen = 0
    socket.on('data', () => {
      seen += 1
      if (seen === 1) {
        const { publicKey } = generateKeyPairSync('x25519')
        const pub = Buffer.from(publicKey.export({ format: 'jwk' }).x!, 'base64url')
        socket.write(frame({ t: 'hello', v: 1, pub: pub.toString('base64url'), n: randomBytes(32).toString('base64url') }))
      } else if (seen === 2) resolve(socket) // reveal: this socket is now 'confirming'
    })
    socket.once('close', () => reject(Error('dropped before reveal')))
  })
}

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

describe('C06-L1 N01 只踢 handshake：发过 hello 的无钥连接不可踢', () => {
  it('4 个只发了明文 hello 的连接，让持有设备密钥的客户端被拒（busy）', async () => {
    const name = linkName()
    const key = randomBytes(32)
    const server = await listenLocal({ name, deviceKey: key, onPair: async () => true, handle: async () => 'pong' })
    cleanups.push(() => server.close())
    expect(await legitimateTry(name, key)).toEqual({ ok: true }) // 对照：没人占位时能连上

    const squat: Socket[] = []
    for (let i = 0; i < 4; i++) squat.push(await helloSquatter(name))
    cleanups.push(() => squat.forEach(s => s.destroy()))

    const result = await legitimateTry(name, key)
    expect(result, `持钥客户端在 4 个 hello 占位时：${JSON.stringify(result)}`).toEqual({ ok: true })
  })
})
