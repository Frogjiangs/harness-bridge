// @vitest-environment node
/**
 * W5-9 · P0 Regression & Stress Suite for JobStore.claimScope() POSIX Mutual Exclusion & SQLITE_IOERR Fix.
 * Covers:
 * 1. Exact W4-9 8-thread claimScope() + #scheduleOwnerSweep() split-brain & SQLITE_IOERR reproduction.
 * 2. High-intensity 16-thread dual-scope contention with concurrent ephemeral scope churn & orphan sweep.
 * 3. Cross-process + multi-thread hybrid fcntl lock preservation (ensuring failing peers/sweepers never drop OS locks).
 * 4. 6-process OS-level claimScope() contention verified with atomic O_EXCL critical-section marker.
 * 5. Abrupt SIGKILL crash recovery takeover, bounded orphan cleanup, and legacy DatabaseSync interop.
 */
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, readdirSync, rmSync, unlinkSync, writeSync } from 'node:fs'
import { platform, tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Worker } from 'node:worker_threads'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { JobStore } from '../src/store.ts'

vi.setConfig({ testTimeout: 60_000, hookTimeout: 30_000 })

const STORE_URL = new URL('../src/store.ts', import.meta.url).href
const cleanups: Array<() => unknown> = []

afterEach(async () => {
  while (cleanups.length > 0) {
    try { await cleanups.pop()?.() } catch { /* best-effort cleanup */ }
  }
})

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 }))
  return dir
}

function emitMetric(ctx: { task: { meta: object } }, name: string, data: Record<string, number | string>): void {
  ;(ctx.task.meta as Record<string, unknown>)[name] = data
  const line = `[p0-claimscope-metric] ${name} ` + Object.entries(data).map(([k, v]) => `${k}=${v}`).join(' ')
  try { writeSync(2, line + '\n') } catch { /* ignore */ }
}

function ownerFiles(file: string, suffix = '.owner-'): string[] {
  const prefix = basename(file) + suffix
  return readdirSync(dirname(file)).filter(
    name => name.startsWith(prefix) && /^[0-9a-f]{64}$/.test(name.slice(prefix.length)),
  )
}

function ownerPath(file: string, scope: string): string {
  return file + '.owner-' + createHash('sha256').update(scope).digest('hex')
}

async function runWorkers<T>(code: string, count: number, payloadOf: (i: number) => Record<string, unknown>): Promise<T[]> {
  const gate = new Int32Array(new SharedArrayBuffer(16))
  const workers = Array.from({ length: count }, (_, i) =>
    new Worker(code, { eval: true, workerData: { ...payloadOf(i), i, gate: gate.buffer } }),
  )
  const results = Promise.all(workers.map(w => new Promise<T>((resolve, reject) => {
    w.once('message', msg => resolve(msg as T))
    w.once('error', reject)
    w.once('exit', exitCode => {
      if (exitCode !== 0) reject(new Error(`worker exited with code ${exitCode}`))
    })
  })))
  const deadline = Date.now() + 25_000
  while (Atomics.load(gate, 1) < count && Date.now() < deadline) {
    await new Promise(r => setTimeout(r, 5))
  }
  Atomics.store(gate, 0, 1)
  Atomics.notify(gate, 0)
  try {
    return await results
  } finally {
    await Promise.allSettled(workers.map(w => w.terminate()))
  }
}

type LockReport = {
  i: number
  acquired: number
  alreadyEnabled: number
  overlapDetected: number
  maxObservedHolders: number
  error?: string
}

// Exact W4-9 reproduction worker: opens fresh JobStore (triggering #scheduleOwnerSweep)
// while hammering claimScope('shared-hot-scope') / hold / release.
const W4_REPRO_WORKER = `
const { workerData, parentPort } = require('node:worker_threads')
const gate = new Int32Array(workerData.gate)
const lockState = new Int32Array(workerData.lockState)
const sleep = ms => new Promise(r => setTimeout(r, ms))

import(workerData.url).then(async ({ JobStore }) => {
  Atomics.add(gate, 1, 1)
  Atomics.wait(gate, 0, 0, 25000)
  let acquired = 0
  let alreadyEnabled = 0
  let overlapDetected = 0
  let maxObservedHolders = 0
  try {
    for (let round = 0; round < workerData.rounds; round++) {
      const store = new JobStore(workerData.file, { busyTimeoutMs: 5000 })
      try {
        for (let attempt = 0; attempt < 4; attempt++) {
          let release
          try {
            release = store.claimScope('shared-hot-scope')
          } catch (err) {
            if (err instanceof Error && err.message === 'ALREADY_ENABLED') {
              alreadyEnabled++
              await sleep(1)
              continue
            }
            throw err
          }
          acquired++
          const nowHolders = Atomics.add(lockState, 0, 1) + 1
          if (nowHolders > maxObservedHolders) maxObservedHolders = nowHolders
          if (nowHolders > 1) overlapDetected++
          await sleep(2)
          Atomics.sub(lockState, 0, 1)
          release()
        }
      } finally {
        store.close()
      }
    }
    parentPort.postMessage({ i: workerData.i, acquired, alreadyEnabled, overlapDetected, maxObservedHolders })
  } catch (err) {
    parentPort.postMessage({
      i: workerData.i, acquired, alreadyEnabled, overlapDetected, maxObservedHolders,
      error: String((err && err.stack) || err),
    })
  }
}).catch(err => {
  Atomics.add(gate, 1, 1)
  parentPort.postMessage({ i: workerData.i, acquired: 0, alreadyEnabled: 0, overlapDetected: 0, maxObservedHolders: 0, error: String((err && err.stack) || err) })
})
`

// Higher-intensity 16-thread worker: contends on 2 hot scopes with tight hold windows while
// churning ephemeral scopes each round so #scheduleOwnerSweep() continuously unlinks neighbors.
const HIGH_INTENSITY_WORKER = `
const { workerData, parentPort } = require('node:worker_threads')
const gate = new Int32Array(workerData.gate)
const lockState = new Int32Array(workerData.lockState)
const sleep = ms => new Promise(r => setTimeout(r, ms))

import(workerData.url).then(async ({ JobStore }) => {
  Atomics.add(gate, 1, 1)
  Atomics.wait(gate, 0, 0, 25000)
  let acquired = 0
  let alreadyEnabled = 0
  let overlapDetected = 0
  let maxObservedHolders = 0
  const scopes = ['hot-alpha', 'hot-beta']
  try {
    for (let round = 0; round < workerData.rounds; round++) {
      const store = new JobStore(workerData.file, { busyTimeoutMs: 5000 })
      try {
        // Churn an ephemeral scope to keep #scheduleOwnerSweep() actively finding and unlinking files.
        store.claimScope('churn-' + workerData.i + '-' + round)()
        for (let attempt = 0; attempt < 4; attempt++) {
          const idx = (workerData.i + round + attempt) % scopes.length
          const scope = scopes[idx]
          let release
          try {
            release = store.claimScope(scope)
          } catch (err) {
            if (err instanceof Error && err.message === 'ALREADY_ENABLED') {
              alreadyEnabled++
              await new Promise(r => setImmediate(r))
              continue
            }
            throw err
          }
          acquired++
          const nowHolders = Atomics.add(lockState, idx, 1) + 1
          if (nowHolders > maxObservedHolders) maxObservedHolders = nowHolders
          if (nowHolders > 1) overlapDetected++
          if (attempt % 2 === 0) await sleep(1)
          else await new Promise(r => setImmediate(r))
          Atomics.sub(lockState, idx, 1)
          release()
        }
      } finally {
        store.close()
      }
    }
    parentPort.postMessage({ i: workerData.i, acquired, alreadyEnabled, overlapDetected, maxObservedHolders })
  } catch (err) {
    parentPort.postMessage({
      i: workerData.i, acquired, alreadyEnabled, overlapDetected, maxObservedHolders,
      error: String((err && err.stack) || err),
    })
  }
}).catch(err => {
  Atomics.add(gate, 1, 1)
  parentPort.postMessage({ i: workerData.i, acquired: 0, alreadyEnabled: 0, overlapDetected: 0, maxObservedHolders: 0, error: String((err && err.stack) || err) })
})
`

describe('P0-106 · JobStore.claimScope() POSIX zero-split-brain & zero-SQLITE_IOERR', () => {
  it('reproduces and eliminates W4-9 8-thread claimScope split-brain and SQLITE_IOERR under concurrent sweep', async (ctx) => {
    const dir = tempDir('hb-p0-repro8-')
    const file = join(dir, 'jobs.sqlite')
    const seed = new JobStore(file)
    seed.close()

    const lockState = new SharedArrayBuffer(16)
    const threads = 8
    const rounds = 25
    const t0 = performance.now()
    const out = await runWorkers<LockReport>(W4_REPRO_WORKER, threads, () => ({
      url: STORE_URL,
      file,
      rounds,
      lockState,
    }))
    const elapsedMs = performance.now() - t0

    const totalAcquired = out.reduce((s, r) => s + r.acquired, 0)
    const totalBusy = out.reduce((s, r) => s + r.alreadyEnabled, 0)
    const totalOverlaps = out.reduce((s, r) => s + r.overlapDetected, 0)
    const maxHolders = Math.max(0, ...out.map(r => r.maxObservedHolders))
    const errors = out.filter(r => r.error !== undefined).map(r => ({ i: r.i, error: r.error }))

    emitMetric(ctx, 'w4_repro8', {
      elapsedMs: Number(elapsedMs.toFixed(1)),
      threads,
      acquired: totalAcquired,
      alreadyEnabled: totalBusy,
      overlaps: totalOverlaps,
      maxHolders,
      errorCount: errors.length,
      firstError: errors[0]?.error?.split('\n')[0] ?? 'none',
    })

    expect(errors, `unexpected claimScope errors: ${JSON.stringify(errors)}`).toEqual([])
    expect(totalAcquired).toBeGreaterThan(0)
    expect(totalOverlaps, `split-brain overlaps=${totalOverlaps}, maxHolders=${maxHolders}`).toBe(0)
    expect(maxHolders).toBeLessThanOrEqual(1)
  })

  it('holds 0 split-brain and 0 IOERR across 16 threads, 2 hot scopes, ephemeral scope churn, and sweeps all orphans cleanly', async (ctx) => {
    const dir = tempDir('hb-p0-hammer16-')
    const file = join(dir, 'jobs.sqlite')
    const seed = new JobStore(file)
    seed.close()

    const lockState = new SharedArrayBuffer(16)
    const threads = 16
    const rounds = 20
    const t0 = performance.now()
    const out = await runWorkers<LockReport>(HIGH_INTENSITY_WORKER, threads, () => ({
      url: STORE_URL,
      file,
      rounds,
      lockState,
    }))
    const elapsedMs = performance.now() - t0

    const totalAcquired = out.reduce((s, r) => s + r.acquired, 0)
    const totalBusy = out.reduce((s, r) => s + r.alreadyEnabled, 0)
    const totalOverlaps = out.reduce((s, r) => s + r.overlapDetected, 0)
    const maxHolders = Math.max(0, ...out.map(r => r.maxObservedHolders))
    const errors = out.filter(r => r.error !== undefined).map(r => ({ i: r.i, error: r.error }))

    emitMetric(ctx, 'hammer16_dual', {
      elapsedMs: Number(elapsedMs.toFixed(1)),
      threads,
      acquired: totalAcquired,
      alreadyEnabled: totalBusy,
      overlaps: totalOverlaps,
      maxHolders,
      errorCount: errors.length,
      firstError: errors[0]?.error?.split('\n')[0] ?? 'none',
    })

    expect(errors, `unexpected errors in 16-thread hammer: ${JSON.stringify(errors)}`).toEqual([])
    expect(totalAcquired).toBeGreaterThan(0)
    expect(totalOverlaps, `split-brain in 16-thread hammer: overlaps=${totalOverlaps}, maxHolders=${maxHolders}`).toBe(0)
    expect(maxHolders).toBeLessThanOrEqual(1)

    // Verify all ephemeral + released hot scope .owner-<sha256> files sweep cleanly down to 0 (no unbounded growth).
    const sweeper = new JobStore(file)
    cleanups.push(() => sweeper.close())
    await vi.waitFor(() => {
      expect(ownerFiles(file)).toEqual([])
    }, { timeout: 10_000 })
  })

  it('never drops cross-process OS lock when sibling threads fail claimScope or run owner sweeps', async (ctx) => {
    const dir = tempDir('hb-p0-fcntl-')
    const file = join(dir, 'jobs.sqlite')
    const holder = new JobStore(file)
    cleanups.push(() => holder.close())

    const scope = 'fcntl-guarded-scope'
    const release = holder.claimScope(scope)

    // Spawn an external OS process that probes claimScope(scope) continuously while parent holds it.
    const childCode = `
      import { JobStore } from ${JSON.stringify(STORE_URL)};
      import { createInterface } from 'node:readline';
      const file = process.argv[1];
      const scope = process.argv[2];
      const sleep = ms => new Promise(r => setTimeout(r, ms));
      let finalProbe = false, released = false;
      const resume = Promise.withResolvers();
      const input = createInterface({ input: process.stdin });
      input.on('line', line => {
        if (line === 'CHECK') finalProbe = true;
        if (line === 'RELEASED') resume.resolve();
      });
      let busyDuringHold = 0;
      let breachesDuringHold = 0;
      let acquiredAfterRelease = false;
      const errors = [];
      process.stdout.write('READY\\n');
      const deadline = Date.now() + 15_000;
      while (Date.now() < deadline) {
        const s = new JobStore(file, { busyTimeoutMs: 5000 });
        try {
          try {
            const rel = s.claimScope(scope);
            if (!released) {
              breachesDuringHold++;
              rel();
            } else {
              acquiredAfterRelease = true;
              rel();
              s.close();
              break;
            }
          } catch (err) {
            if (err instanceof Error && err.message === 'ALREADY_ENABLED') {
              if (!released) busyDuringHold++;
            } else {
              errors.push(String((err && err.stack) || err));
            }
          }
        } finally {
          s.close();
        }
        // The final synchronous probe above still ran under the parent's reservation.
        if (finalProbe && !released) {
          process.stdout.write('CHECKED\\n');
          await resume.promise;
          released = true;
        } else await sleep(2);
      }
      process.stdout.write('RESULT:' + JSON.stringify({ busyDuringHold, breachesDuringHold, acquiredAfterRelease, errors }) + '\\n');
      process.stdin.pause();
      process.exit(0);
    `

    const child = spawn(process.execPath, ['--input-type=module', '-e', childCode, file, scope], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })
    cleanups.push(() => { if (child.exitCode === null) child.kill('SIGKILL') })
    const exited = new Promise<number | null>(resolve => child.once('exit', resolve))

    const checked = Promise.withResolvers<void>()
    let stdout = ''
    let stderr = ''
    child.stderr.on('data', d => { stderr += String(d) })
    await new Promise<void>((resolve, reject) => {
      child.stdout.on('data', d => {
        stdout += String(d)
        if (stdout.includes('READY\n')) resolve()
        if (stdout.includes('CHECKED\n')) checked.resolve()
      })
      child.once('exit', code => reject(new Error(`child exited early (${code}): ${stderr}`)))
    })

    // While parent holds the lock AND external process probes it, 4 sibling threads in THIS process
    // hammer claimScope(scope) and #scheduleOwnerSweep()!
    const SIBLING_WORKER = `
      const { workerData, parentPort } = require('node:worker_threads')
      const gate = new Int32Array(workerData.gate)
      const sleep = ms => new Promise(r => setTimeout(r, ms))
      import(workerData.url).then(async ({ JobStore }) => {
        Atomics.add(gate, 1, 1)
        Atomics.wait(gate, 0, 0, 25000)
        let alreadyEnabled = 0
        let breaches = 0
        let error
        try {
          for (let k = 0; k < 30; k++) {
            const s = new JobStore(workerData.file, { busyTimeoutMs: 5000 })
            try {
              const rel = s.claimScope(workerData.scope)
              breaches++
              rel()
            } catch (err) {
              if (err instanceof Error && err.message === 'ALREADY_ENABLED') alreadyEnabled++
              else throw err
            } finally {
              // Let the scheduled owner-file sweep actually run before close() cancels it.
              await new Promise(resolve => setImmediate(resolve))
              s.close()
            }
            await sleep(2)
          }
        } catch (err) {
          error = String((err && err.stack) || err)
        }
        parentPort.postMessage({ alreadyEnabled, breaches, error })
      })
    `

    const siblingOut = await runWorkers<{ alreadyEnabled: number; breaches: number; error?: string }>(
      SIBLING_WORKER,
      4,
      () => ({ url: STORE_URL, file, scope }),
    )

    // No acquisition between release() and delivery of RELEASED can be miscounted as overlap.
    child.stdin.write('CHECK\n')
    await Promise.race([checked.promise, exited.then(() => { throw Error('missing final probe: ' + stderr) })])
    release()
    child.stdin.write('RELEASED\n')
    child.stdin.end()

    const exitCode = await exited
    expect(exitCode, `child stderr: ${stderr}`).toBe(0)
    const match = /RESULT:(\{.*\})/.exec(stdout)
    expect(match, `missing RESULT line in stdout: ${stdout}`).toBeTruthy()
    const childResult = JSON.parse(match![1]!) as {
      busyDuringHold: number
      breachesDuringHold: number
      acquiredAfterRelease: boolean
      errors: string[]
    }

    const siblingBusy = siblingOut.reduce((s, r) => s + r.alreadyEnabled, 0)
    const siblingBreaches = siblingOut.reduce((s, r) => s + r.breaches, 0)
    const siblingErrors = siblingOut.filter(r => r.error !== undefined)

    emitMetric(ctx, 'cross_proc_fcntl', {
      siblingBusy,
      siblingBreaches,
      childBusyDuringHold: childResult.busyDuringHold,
      childBreachesDuringHold: childResult.breachesDuringHold,
      childAcquiredAfterRelease: String(childResult.acquiredAfterRelease),
    })

    expect(siblingErrors).toEqual([])
    expect(siblingBreaches).toBe(0)
    expect(siblingBusy).toBe(120)
    expect(childResult.errors).toEqual([])
    expect(childResult.breachesDuringHold).toBe(0)
    expect(childResult.busyDuringHold).toBeGreaterThan(0)
    expect(childResult.acquiredAfterRelease).toBe(true)
  })

  it('enforces 0 split-brain across 6 concurrent OS processes verified by atomic O_EXCL marker', async (ctx) => {
    const dir = tempDir('hb-p0-multiproc-')
    const file = join(dir, 'jobs.sqlite')
    const marker = join(dir, 'critical-section.active')
    const seed = new JobStore(file)
    seed.close()

    const procCode = `
      import { closeSync, openSync, unlinkSync } from 'node:fs';
      import { JobStore } from ${JSON.stringify(STORE_URL)};
      const file = process.argv[1];
      const marker = process.argv[2];
      const idx = Number(process.argv[3]);
      const rounds = Number(process.argv[4]);
      const sleep = ms => new Promise(r => setTimeout(r, ms));
      let acquired = 0;
      let alreadyEnabled = 0;
      let overlaps = 0;
      const errors = [];
      for (let round = 0; round < rounds; round++) {
        const s = new JobStore(file, { busyTimeoutMs: 5000 });
        try {
          for (let attempt = 0; attempt < 4; attempt++) {
            let release;
            try {
              release = s.claimScope('multiproc-hot');
            } catch (err) {
              if (err instanceof Error && err.message === 'ALREADY_ENABLED') {
                alreadyEnabled++;
                await sleep(1);
                continue;
              }
              errors.push(String((err && err.stack) || err));
              continue;
            }
            acquired++;
            let fd = -1;
            try {
              // Atomic O_EXCL probe: if another OS process is concurrently inside the critical section,
              // this MUST fail with EEXIST!
              fd = openSync(marker, 'wx');
              closeSync(fd);
              fd = -1;
              await sleep(2);
              unlinkSync(marker);
            } catch (err) {
              if (fd !== -1) { try { closeSync(fd); } catch {} }
              const code = err && typeof err === 'object' ? err.code : '';
              if (code === 'EEXIST' || code === 'ENOENT') overlaps++;
              else errors.push('marker:' + String((err && err.stack) || err));
            } finally {
              release();
            }
          }
        } finally {
          s.close();
        }
      }
      process.stdout.write(JSON.stringify({ idx, acquired, alreadyEnabled, overlaps, errors }) + '\\n');
    `

    const procCount = 6
    const rounds = 15
    const t0 = performance.now()
    const procs = Array.from({ length: procCount }, (_, i) => {
      const child = spawn(process.execPath, ['--input-type=module', '-e', procCode, file, marker, String(i), String(rounds)], {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      })
      cleanups.push(() => { if (child.exitCode === null) child.kill('SIGKILL') })
      return new Promise<{ idx: number; acquired: number; alreadyEnabled: number; overlaps: number; errors: string[] }>((resolve, reject) => {
        let out = ''
        let err = ''
        child.stdout.on('data', d => { out += String(d) })
        child.stderr.on('data', d => { err += String(d) })
        child.once('exit', code => {
          if (code !== 0) reject(new Error(`proc ${i} exited ${code}: ${err}`))
          else {
            try { resolve(JSON.parse(out.trim())) }
            catch (e) { reject(new Error(`proc ${i} bad json (${String(e)}): ${out} / ${err}`)) }
          }
        })
      })
    })
    const results = await Promise.all(procs)
    const elapsedMs = performance.now() - t0

    const totalAcquired = results.reduce((s, r) => s + r.acquired, 0)
    const totalBusy = results.reduce((s, r) => s + r.alreadyEnabled, 0)
    const totalOverlaps = results.reduce((s, r) => s + r.overlaps, 0)
    const allErrors = results.flatMap(r => r.errors)

    emitMetric(ctx, 'multiproc6_oexcl', {
      elapsedMs: Number(elapsedMs.toFixed(1)),
      procs: procCount,
      acquired: totalAcquired,
      alreadyEnabled: totalBusy,
      overlaps: totalOverlaps,
      errorCount: allErrors.length,
    })

    expect(allErrors).toEqual([])
    expect(totalAcquired).toBeGreaterThan(0)
    expect(totalOverlaps, `OS-level multi-process split-brain detected: ${totalOverlaps}`).toBe(0)
  })

  it('recovers immediately after SIGKILL crash, sweeps 40 stale owner files without orphan growth, and stays compatible with legacy writers', async () => {
    const dir = tempDir('hb-p0-crash-orphan-')
    const file = join(dir, 'jobs.sqlite')

    // 1. Cross-process SIGKILL crash recovery: child acquires lock and dies abruptly without release().
    const victimCode = `
      import { JobStore } from ${JSON.stringify(STORE_URL)};
      const store = new JobStore(process.argv[1]);
      store.claimScope('crash-takeover');
      // A live store must retain its SQLite reservation even without a retained release callback.
      global.gc();
      await new Promise(resolve => setImmediate(resolve));
      process.stdout.write('LOCKED\\n');
      setInterval(() => store.countJobs('crash-takeover'), 60_000);
    `
    const victim = spawn(process.execPath, ['--expose-gc', '--input-type=module', '-e', victimCode, file], {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    })
    cleanups.push(() => { if (victim.exitCode === null) victim.kill('SIGKILL') })

    let victimErr = ''
    victim.stderr.on('data', d => { victimErr += String(d) })
    await new Promise<void>((resolve, reject) => {
      let out = ''
      victim.stdout.on('data', d => {
        out += String(d)
        if (out.includes('LOCKED\n')) resolve()
      })
      victim.once('exit', code => reject(new Error(`victim exited early (${code}): ${victimErr}`)))
    })

    const store = new JobStore(file)
    cleanups.push(() => store.close())
    expect(() => store.claimScope('crash-takeover')).toThrow(/^ALREADY_ENABLED$/)

    // Hard SIGKILL: kernel releases OS lock immediately; takeover must succeed cleanly.
    const victimExited = new Promise<void>(resolve => victim.once('exit', () => resolve()))
    victim.kill('SIGKILL')
    await victimExited

    const takenOver = store.claimScope('crash-takeover')
    takenOver()

    // 2. Bounded orphan cleanup + legacy DatabaseSync interop.
    for (let i = 0; i < 40; i++) {
      store.claimScope(`orphan-burst-${i}`)()
    }
    const activeScope = 'live:active-keeper'
    const releaseActive = store.claimScope(activeScope)
    try {
      const sweeper = new JobStore(file)
      cleanups.push(() => sweeper.close())
      await vi.waitFor(() => {
        const legacyName = basename(ownerPath(file, activeScope))
        expect(ownerFiles(file)).toEqual([legacyName])
        if (platform() !== 'win32') expect(ownerFiles(file, '.owners-')).toEqual([legacyName.replace('.owner-', '.owners-')])
      }, { timeout: 10_000 })

      // Legacy direct DatabaseSync writer must still observe SQLITE_BUSY (errcode 5) on the active owner file.
      const legacy = new DatabaseSync(ownerPath(file, activeScope), { timeout: 0 })
      try {
        expect(() => legacy.exec('BEGIN IMMEDIATE')).toThrow(expect.objectContaining({ errcode: 5 }))
      } finally {
        legacy.close()
      }
    } finally {
      releaseActive()
    }

    // After releasing the active scope, a fresh sweep cleans the final owner file down to 0.
    const finalSweeper = new JobStore(file)
    cleanups.push(() => finalSweeper.close())
    await vi.waitFor(() => {
      expect(ownerFiles(file)).toEqual([])
      expect(ownerFiles(file, '.owners-')).toEqual([])
    }, { timeout: 10_000 })
  })
})

it('a delayed legacy POSIX unlink cannot give a second 106 process the same scope', async () => {
  if (platform() === 'win32') return
  const file = join(tempDir('hb-late-probe-'), 'jobs.sqlite'), scope = 'live:legacy'
  const a = new JobStore(file), b = new JobStore(file)
  cleanups.push(() => a.close(), () => b.close())
  const name = ownerPath(file, scope), probe = new DatabaseSync(name)
  probe.exec('BEGIN IMMEDIATE; ROLLBACK')
  probe.close()
  const release = a.claimScope(scope)
  try {
    unlinkSync(name)
    expect(() => b.claimScope(scope)).toThrow('ALREADY_ENABLED')
    b.claimScope('live:other')()
  } finally { release() }
  b.claimScope(scope)()
  const sweep = new JobStore(file)
  cleanups.push(() => sweep.close())
  await vi.waitFor(() => {
    expect(readdirSync(dirname(file)).filter(n => n.startsWith(basename(file) + '.owners-'))).toEqual([])
  })
})
