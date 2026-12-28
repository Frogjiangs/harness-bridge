// C06 · H12 激活记录异步写 × 停用时文件被占用 × bridge_health / doctor 误判。
// live-index.ts 的 replaceOnce() 在卸载时只做一次 renameSync，遇到短暂 EBUSY/EPERM 就静默放弃，
// 不重试，留下旧的 phase:'ready'（带仍在运行的 DSH pid）。bridge_health 于是继续判定为 loaded，
// 引导用户去会话面板配对，而不是提示「Harness Bridge 已在 DSH 停用」。
// 真实 live-index + 真实 health-report，不碰日用 DSH、不联网。
import type { PathLike } from 'node:fs'
import { readFileSync, writeFileSync } from 'node:fs'
import type { Context, Fiber } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createDesktopHealth, hostEvidence, NEXT } from '../../../../src/health-report.ts'
import * as liveIndex from '../../../../src/live-index.ts'
import { attachCapabilities, parseActivation, type ActivationRecord } from '../../../../src/live-service.ts'
import { createDesktopFixture } from '../../../desktop-fixture.ts'

const fsHooks = vi.hoisted(() => ({
  rename: undefined as undefined | ((from: string, to: string) => void),
}))

vi.mock('node:fs', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs')>()
  const renameSync = (from: PathLike, to: PathLike) => {
    fsHooks.rename?.(String(from), String(to))
    return real.renameSync(from, to)
  }
  return { ...real, default: { ...real, renameSync }, renameSync }
})

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
const busy = () => Object.assign(new Error('EBUSY: resource busy or locked, rename'), { code: 'EBUSY' })

function readRecord(file: string): ActivationRecord | undefined {
  try {
    return parseActivation(JSON.parse(readFileSync(file, 'utf8')))
  } catch {
    return undefined
  }
}

afterEach(() => {
  fsHooks.rename = undefined
  vi.restoreAllMocks()
})

describe('C06-A1 H12 停用时激活记录被短暂占用', () => {
  it('卸载写 closed 时遇一次 10ms 级 EBUSY，仍应落盘 closed，不能让 bridge_health 误报 Bridge 已载入', { timeout: 15_000 }, async () => {
    let bridge: Fiber | undefined
    const fixture = await createDesktopFixture({
      async installBundle(host) {
        bridge = await host.plugin(liveIndex)
      },
    })
    const file = liveIndex.activationPath()
    const home = file.replace(/[\\/]state[\\/]harness-bridge[\\/]activation\.json$/, '')
    try {
      await expect.poll(() => readRecord(file)?.phase).toBe('ready')

      // 模拟杀毒/索引器/CLI 在卸载瞬间短暂占用 activation.json（只拦第一次 rename）
      let holdOnce = true
      fsHooks.rename = (from, to) => {
        if (!to.endsWith('activation.json')) return
        const phase = (JSON.parse(readFileSync(from, 'utf8')) as ActivationRecord).phase
        if (phase === 'closed' && holdOnce) {
          holdOnce = false
          throw busy()
        }
      }

      await bridge!.dispose()
      await sleep(120) // 给异步重试窗口（如果实现会重试的话）

      const onDisk = readRecord(file)
      // 模拟 DSH Desktop 进程仍在运行（只停用了 Harness Bridge 插件，没关 DSH）
      const probes = {
        alive: (pid: number) => pid === process.pid,
        bootedAt: () => 0,
        read: (p: string) => {
          try { return readFileSync(p, 'utf8') } catch { return undefined }
        },
      }
      const evidence = hostEvidence(home, probes)
      const health = createDesktopHealth(
        { handle: async () => ({ target: 'desktop', paired: false, pending: false, simulation: false, mode: 'subscription', allowSend: false }) },
        { home: () => home, probes },
      )
      const diag = (await health()).diagnostics as { state: string; next: string }
      const actual = JSON.stringify({ onDisk, evidence, diag })

      expect(onDisk?.phase, actual).toBe('closed')
      expect(evidence.status, actual).toBe('closed')
      expect(diag.state, actual).toBe('unavailable')
      expect(diag.next, actual).toBe(NEXT.bridgeClosed)
    } finally {
      await Promise.resolve(bridge?.dispose()).catch(() => {})
      await fixture.close()
    }
  })

  it('卸载重试等待期间新实例已启动，立即放弃旧 closed 重试，不覆盖新 ready', { timeout: 15_000 }, async () => {
    let bridge: Fiber | undefined
    let reloaded: Fiber | undefined
    const fixture = await createDesktopFixture({
      async installBundle(host) {
        bridge = await host.plugin(liveIndex)
      },
    })
    const file = liveIndex.activationPath()
    try {
      await expect.poll(() => readRecord(file)?.phase).toBe('ready')
      let holdClosed = true
      let closedAttempts = 0
      const firstClose = Promise.withResolvers<void>()
      fsHooks.rename = (from, to) => {
        if (!to.endsWith('activation.json')) return
        const phase = (JSON.parse(readFileSync(from, 'utf8')) as ActivationRecord).phase
        if (phase === 'closed') {
          closedAttempts++
          firstClose.resolve()
          if (holdClosed) throw busy()
        }
      }
      const disposing = bridge!.dispose()
      await firstClose.promise
      expect(closedAttempts).toBe(1)
      // 新实例在重试窗口内启动，旧 closed 重试必须立即取消，放开锁后也不能把 ready 改回 closed
      // A task-aware fiber still owns the remote until the pending close settles.
      // Start the incoming writer without registering a second copy of the same RPC.
      reloaded = await fixture.host.plugin((ctx: Context) => {
        liveIndex.installActivation(ctx, attachCapabilities(ctx), file).arm()
      })
      expect(reloaded.state).toBe(2)
      holdClosed = false
      await disposing
      await expect.poll(() => readRecord(file)?.phase).toBe('ready')
      await sleep(120)
      expect(readRecord(file)?.phase).toBe('ready')
      expect(closedAttempts).toBe(1)
    } finally {
      fsHooks.rename = undefined
      await Promise.resolve(reloaded?.dispose()).catch(() => {})
      await Promise.resolve(bridge?.dispose()).catch(() => {})
      await fixture.close()
    }
  })

  it('卸载重试等待期间别的进程接管记录，立即放弃 closed 重试，保留新进程记录', { timeout: 15_000 }, async () => {
    let bridge: Fiber | undefined
    const fixture = await createDesktopFixture({
      async installBundle(host) {
        bridge = await host.plugin(liveIndex)
      },
    })
    const file = liveIndex.activationPath()
    try {
      await expect.poll(() => readRecord(file)?.phase).toBe('ready')
      const original = readRecord(file)!
      let holdOnce = true
      let closedAttempts = 0
      const firstClose = Promise.withResolvers<void>()
      fsHooks.rename = (from, to) => {
        if (!to.endsWith('activation.json')) return
        const phase = (JSON.parse(readFileSync(from, 'utf8')) as ActivationRecord).phase
        if (phase === 'closed') {
          closedAttempts++
          firstClose.resolve()
          if (holdOnce) {
            holdOnce = false
            throw busy()
          }
        }
      }
      const disposing = bridge!.dispose()
      await firstClose.promise
      expect(closedAttempts).toBe(1)
      // 另一个 DSH 进程接管 activation.json
      const foreign: ActivationRecord = { ...original, pid: process.pid + 100_000, phase: 'ready' }
      writeFileSync(file, JSON.stringify(foreign) + '\n')
      await disposing
      await sleep(120)
      expect(readRecord(file)).toEqual(foreign)
      expect(closedAttempts).toBe(1)
    } finally {
      fsHooks.rename = undefined
      await Promise.resolve(bridge?.dispose()).catch(() => {})
      await fixture.close()
    }
  })
})
