// C06 · 连接层（N01 停用报 host-closed × 断线结束等待）× 记住本机自动重连 × 撤销/重绑。
// 1. 客户端在跑 bridge_wait 时宿主停用桥接（disable）或卸载：closeBinding 先置 b.closed=true 并 await runner.stop()，
//    runner.stop() 立刻唤醒 wait，wait 走到 desktop.ts:239 permit() 抛出 UNPAIRED，在 server.close() 发 bye(closing) 之前
//    就回包给客户端，DesktopClient 把它判成 revoked（“授权已被本人在 DSH 撤回”）而不是 host-closed。
// 2. RememberedClient 在旧连接尚未触发 closed 时本机授权被撤回并重新登记新授权：handle() 调 this.close() 永久置
//    detached=true，新授权生效后客户端仍永远报 DEVICE_DETACHED，无法自动重连。
// 真实命名管道、真实 DesktopClient / RememberedClient / createDesktopHost，不碰日用 DSH、不联网。
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { parseView, request, type PanelAction } from '../../../../src/client/remote.ts'
import { DesktopClient } from '../../../../src/desktop-client.ts'
import { installDesktop } from '../../../../src/desktop.ts'
import { createDesktopHealth, NEXT } from '../../../../src/health-report.ts'
import { listenLocal } from '../../../../src/local-link.ts'
import { RememberedClient } from '../../../../src/remembered-client.ts'
import { clearDevice, devicePipe, enrollDevice, loadDevice } from '../../../../src/remembered-device.ts'
import { JobStore } from '../../../../src/store.ts'
import { createDesktopFixture } from '../../../desktop-fixture.ts'

const cleanups: Array<() => unknown> = []
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.()
})

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))
async function until(check: () => boolean | Promise<boolean>, ms = 6000) {
  for (const end = Date.now() + ms; !(await check());) {
    if (Date.now() > end) throw Error('condition not met in time')
    await sleep(10)
  }
}

describe('C06-C1 停用桥接 × 正在进行的 bridge_wait', () => {
  it('T3 正挂着 bridge_wait 时在 DSH 停用桥接，应报 host-closed 而不是 revoked', { timeout: 20_000 }, async () => {
    const db = new JobStore(':memory:')
    const gate = { entered: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() }
    const fixture = await createDesktopFixture(async (host, studio) => {
      await host.plugin({
        inject: ['llm', 'agents', 'typert', 'typertGateway', 'connection', 'sessions'],
        apply(ctx) {
          ctx.on('agent/pre-step', async ({ signal }, next) => {
            gate.entered.resolve()
            if (!signal.aborted) {
              await Promise.race([
                gate.release.promise,
                new Promise<void>(r => signal.addEventListener('abort', () => r(), { once: true })),
              ])
            }
            return next()
          })
          installDesktop(ctx, studio, db)
        },
      })
    })
    const client = new DesktopClient('simulation')
    cleanups.push(async () => {
      gate.release.resolve()
      client.close()
      await fixture.close()
      db.close()
    })

    const panel = async (action: PanelAction = { kind: 'read' }) =>
      parseView(await request(fixture.client, fixture.sessionId, action), fixture.sessionId)
    const { alias } = await panel({ kind: 'enable', alias: 'c06-wait-' + randomUUID().slice(0, 8) })
    const offer = await client.handle({ kind: 'pair', alias }) as { code: string }
    await until(async () => (await panel()).pending?.code === offer.code)
    await panel({ kind: 'pair', id: (await panel()).pending!.id, accept: true, allowSend: true })
    await until(async () => (await client.handle({ kind: 'connection' }) as { paired: boolean }).paired)

    const ack = await client.handle({ kind: 'submit', requestId: 'c06-w1', text: '测试等待中停用' }) as { id: string }
    await gate.entered.promise

    // T3 正在挂 bridge_wait 等待终态
    const waitErr = client.handle({ kind: 'wait', id: ack.id, until: 'terminal', timeoutMs: 15_000 })
      .then(() => undefined, (e: unknown) => e as { code?: string; message?: string })
    await sleep(50)

    // 本人在 DSH 点击「停用桥接」
    await panel({ kind: 'disable' })
    const err = await waitErr
    const conn = await client.handle({ kind: 'connection' }) as { paired: boolean; ended?: { reason: string } }
    const health = createDesktopHealth(client, {
      home: () => '',
      probes: { alive: () => true, bootedAt: () => 0, read: () => undefined },
    })
    const diag = (await health()).diagnostics as { state: string; next: string }
    const actual = JSON.stringify({ waitErr: err ? { code: err.code, message: err.message } : undefined, ended: conn.ended, diag })

    expect(conn.paired, actual).toBe(false)
    expect(conn.ended?.reason, actual).toBe('host-closed')
    expect(diag.next, actual).toBe(NEXT.hostClosedLink)
  })
})

describe('C06-C2 记住本机客户端在连接未断开前遇到撤销并重绑新授权', () => {
  it('撤回旧授权并重新登记新授权后，RememberedClient 不应被永久锁死为 DEVICE_DETACHED', { timeout: 15_000 }, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hb-c06-rem-'))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }))

    const startHost = async (grant: NonNullable<ReturnType<typeof loadDevice>>) => {
      const server = await listenLocal({
        name: devicePipe(grant),
        deviceKey: grant.key,
        onPair: async () => true,
        handle: async (_peer, body) => {
          const cmd = body as { kind: string }
          if (cmd.kind === 'health') {
            return { simulation: false, ready: true, target: 'desktop', write: grant.write, mode: 'subscription' }
          }
          return []
        },
      })
      cleanups.push(() => server.close())
      return server
    }

    // 1. 登记旧授权并连上
    enrollDevice(dir, 'sess-old', true)
    const oldGrant = loadDevice(dir)!
    const oldServer = await startHost(oldGrant)
    const client = new RememberedClient(dir)
    cleanups.push(() => client.close())
    expect(await client.handle({ kind: 'health' })).toMatchObject({ paired: true, remembered: true })

    // 2. 外部撤销旧授权并登记新授权（例如 CLI 换绑或重绑，旧连接尚未收到关闭事件）
    clearDevice(dir)
    enrollDevice(dir, 'sess-new', true)
    const newGrant = loadDevice(dir)!
    await startHost(newGrant)

    // 3. 在旧管道关闭之前发起一次调用，发现旧授权已失效
    await expect(client.handle({ kind: 'list' })).rejects.toThrow('E_LINK_REVOKED')
    await oldServer.close()

    // 4. 用户从未调用 bridge_disconnect；此时新授权在磁盘和宿主都有效，下一次 bridge_health 应连上新授权，而不是永久报 DEVICE_DETACHED
    const next = await client.handle({ kind: 'health' }) as Record<string, unknown>
    expect(next, JSON.stringify(next)).toMatchObject({ paired: true, remembered: true, ready: true })
  })
})
