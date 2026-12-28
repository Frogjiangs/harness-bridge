/**
 * Activation record writes while another process holds the file (antivirus,
 * indexer, the CLI): the host is never blocked, a newer record is never
 * replaced by an older retry, the record is only ever replaced whole (so the
 * CLI never reads half of one), and an unloaded bridge leaves nothing pending.
 */
import type { PathLike } from 'node:fs'
import { existsSync, readFileSync } from 'node:fs'
import type { Context, Fiber } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as liveIndex from '../../../src/live-index.ts'
import { parseActivation, type ActivationRecord } from '../../../src/live-service.ts'
import { createDesktopFixture } from '../../desktop-fixture.ts'

const fsHooks = vi.hoisted(() => ({
  /** Throw to refuse a rename; runs before the real one. */
  rename: undefined as undefined | ((from: string, to: string) => void),
  /** Every path written with writeFileSync. */
  writes: [] as string[],
}))

vi.mock('node:fs', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs')>()
  const renameSync = (from: PathLike, to: PathLike) => {
    fsHooks.rename?.(String(from), String(to))
    return real.renameSync(from, to)
  }
  const writeFileSync = ((file: Parameters<typeof real.writeFileSync>[0], ...rest: unknown[]) => {
    fsHooks.writes.push(String(file))
    return (real.writeFileSync as (...args: unknown[]) => void)(file, ...rest)
  }) as typeof real.writeFileSync
  return { ...real, default: { ...real, renameSync, writeFileSync }, renameSync, writeFileSync }
})

const ACTIVE = 2
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
const busy = () => Object.assign(new Error('EBUSY: resource busy or locked, rename'), { code: 'EBUSY' })
const isRecord = (to: string) => to.endsWith('activation.json')

function readRecord(file: string): ActivationRecord | undefined {
  try {
    return parseActivation(JSON.parse(readFileSync(file, 'utf8')))
  } catch {
    return undefined
  }
}

function flashPlugin() {
  return {
    name: 'smart-flash-subscriptions',
    apply(ctx: Context) {
      ctx.provide('smartFlashSubscriptions', {
        view: () => ({ pick: 'auto', meters: {} }),
        pick() {},
        owns: () => false,
      })
    },
  }
}

async function liveFixture() {
  let bridge: Fiber | undefined
  const f = await createDesktopFixture({ async installBundle(host) { bridge = await host.plugin(liveIndex) } })
  if (bridge === undefined) throw new Error('live entry did not load')
  const file = liveIndex.activationPath()
  return { ...f, bridge, file, temp: `${file}.${process.pid}.tmp` }
}

/** Resolves once `count()` has not changed for `quietMs`. */
async function settled(count: () => number, quietMs = 150): Promise<number> {
  let last = count()
  for (;;) {
    await sleep(quietMs)
    const now = count()
    if (now === last) return now
    last = now
  }
}

afterEach(() => {
  fsHooks.rename = undefined
  fsHooks.writes.length = 0
  vi.restoreAllMocks()
})

describe('activation record while the file is held', () => {
  it('retries a held record without blocking the host', async () => {
    const wait = vi.spyOn(Atomics, 'wait')
    let held = 2
    fsHooks.rename = (_from, to) => {
      if (isRecord(to) && held-- > 0) throw busy()
    }
    const f = await liveFixture()
    try {
      await expect.poll(() => readRecord(f.file)?.phase).toBe('ready')
      expect(held).toBeLessThan(0)
      expect(wait).not.toHaveBeenCalled()
      expect(existsSync(f.temp)).toBe(false)
    } finally {
      await f.bridge.dispose().catch(() => {})
      await f.close()
    }
  })

  it('never lets an older retry replace a newer record', async () => {
    const landed: boolean[] = []
    let newer = false
    fsHooks.rename = (from, to) => {
      if (!isRecord(to)) return
      const flash = (JSON.parse(readFileSync(from, 'utf8')) as ActivationRecord).flashAvailable
      // Hold the older record until the newer one is in place; then let anything through.
      if (!flash && !newer) throw busy()
      if (flash) newer = true
      landed.push(flash)
    }
    const f = await liveFixture()
    try {
      await f.host.plugin(flashPlugin())
      await expect.poll(() => readRecord(f.file)?.flashAvailable).toBe(true)
      await sleep(200)
      expect(readRecord(f.file)).toMatchObject({ phase: 'ready', flashAvailable: true, pid: process.pid })
      expect(landed.at(-1)).toBe(true)
      expect(landed.slice(landed.indexOf(true))).not.toContain(false)
    } finally {
      await f.bridge.dispose().catch(() => {})
      await f.close()
    }
  })

  it('keeps the bridge running, never writes the record in place and leaves nothing pending on unload', async () => {
    const wait = vi.spyOn(Atomics, 'wait')
    let attempts = 0
    fsHooks.rename = (_from, to) => {
      if (!isRecord(to)) return
      attempts++
      throw busy()
    }
    const f = await liveFixture()
    let disposed = false
    try {
      await expect.poll(() => attempts).toBeGreaterThan(1)
      const before = await settled(() => attempts)
      expect(f.bridge.state).toBe(ACTIVE)
      expect(readRecord(f.file)).toBeUndefined()
      expect(existsSync(f.temp)).toBe(false)

      const guarded = typeof (f.bridge as unknown as { task?: unknown }).task === 'function' && 'signal' in f.bridge
      await f.bridge.dispose()
      disposed = true
      // Only a task-aware fiber waits for the three bounded retries before disposal returns.
      expect(attempts).toBe(before + (guarded ? 4 : 1))
      const after = await settled(() => attempts)
      expect(after).toBe(before + 4)
      expect(existsSync(f.temp)).toBe(false)
      expect(fsHooks.writes.filter(path => path === f.file)).toEqual([])
      expect(wait).not.toHaveBeenCalled()
    } finally {
      if (!disposed) await f.bridge.dispose().catch(() => {})
      await f.close()
    }
  })
})
